//! La app de escritorio: ventana, cuentas, cola de sync y todo lo que la UI puede pedir.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use drafty_core::auth::{self, Source};
use drafty_core::checkout::{Checkout, Worktree, find_checkouts, read_worktree};
use drafty_core::context::{self, Document};
use drafty_core::github::{GitHub, GitHubError, ReviewEvent};
use drafty_core::review::{self, Workspace};
use drafty_core::shell;
use drafty_core::store::{Store, ThreadInput, default_root, make_private_dir, random_id, ref_from_path};
use drafty_core::sync::{Sources, Syncer};
use drafty_core::types::*;
use futures::FutureExt;
use futures::future::{join_all, try_join};
use notify::{RecursiveMode, Watcher};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Theme, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

const POLL: Duration = Duration::from_secs(45);
/// `head` de `file` cuando el lado derecho es el disco.
const WORKTREE: &str = "worktree:";

#[derive(Clone, Serialize)]
struct Account {
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    viewer: Option<String>,
    error: Option<String>,
    source: Option<Source>,
    /// Hay un token y no fue rechazado.
    usable: bool,
}
#[derive(Clone)]
struct Session {
    account: Account,
    gh: Option<GitHub>,
}
/// Las cuentas conectadas y los repos locales.
struct Connections {
    store: Store,
    /// Ordenado: github.com (None) va primero.
    sessions: Mutex<BTreeMap<Option<String>, Session>>,
    checkouts: Mutex<HashMap<String, Arc<Checkout>>>,
}
impl Sources for Connections {
    fn github(&self, r: &RepoRef) -> Result<GitHub> {
        self.gh(r)
            .ok_or_else(|| anyhow!("{} is not connected. Add it in Settings.", r.host.as_deref().unwrap_or(DOTCOM)))
    }
    fn checkout(&self, r: &RepoRef) -> Option<Arc<Checkout>> {
        let dir = self.store.settings().checkouts.remove(&r.key().to_lowercase())?;
        Some(self.checkouts.lock().unwrap().entry(dir.clone()).or_insert_with(|| Arc::new(Checkout::new(dir))).clone())
    }
}
impl Connections {
    fn gh(&self, r: &RepoRef) -> Option<GitHub> {
        self.sessions.lock().unwrap().get(&r.host)?.gh.clone()
    }
    fn live(&self) -> Vec<(Option<String>, GitHub)> {
        self.sessions.lock().unwrap().iter().filter_map(|(h, s)| Some((h.clone(), s.gh.clone()?))).collect()
    }
    fn me(&self, r: &PrRef) -> Author {
        let viewer = self.sessions.lock().unwrap().get(&r.repo.host).and_then(|s| s.account.viewer.clone());
        Author::user(viewer.or_else(|| Some(self.store.snapshot(r)?.viewer)).unwrap_or_else(|| "me".into()))
    }
    async fn state(&self) -> Value {
        let gh = shell::find("gh").await.is_some();
        let accounts: Vec<_> = self.sessions.lock().unwrap().values().map(|s| s.account.clone()).collect();
        json!({ "accounts": accounts, "settings": self.store.settings(), "gh": gh })
    }
    async fn connect_host(&self, host: Option<String>) {
        let found = auth::find_token(host.as_deref()).await;
        let mut account = Account {
            host: host.clone(),
            viewer: None,
            error: None,
            source: found.as_ref().map(|f| f.1),
            usable: false,
        };
        let mut gh = found.and_then(|(token, source)| {
            let gh = GitHub::new(&token, host.as_deref()).ok()?;
            let host = host.clone();
            Some(if source != Source::Gh {
                gh
            } else {
                gh.renewing(move || {
                    let host = host.clone();
                    async move { auth::gh_token(host.as_deref()).await }.boxed()
                })
            })
        });
        if let Some(client) = &gh {
            account.usable = true;
            match client.viewer().await {
                Ok(v) => account.viewer = Some(v),
                Err(e) => {
                    // Sin red igual se puede leer lo que ya está.
                    account.usable = e.downcast_ref::<GitHubError>().is_none_or(|e| e.status != 401);
                    account.error = Some(e.to_string());
                }
            }
        }
        if !account.usable {
            gh = None;
        }
        self.sessions.lock().unwrap().insert(host, Session { account, gh });
    }
    async fn connect(&self) -> Value {
        let hosts: HashSet<Option<String>> = [None]
            .into_iter()
            .chain(self.store.settings().hosts.into_iter().chain(auth::gh_hosts()).map(Some))
            .collect();
        join_all(hosts.into_iter().map(|h| self.connect_host(h))).await;
        self.state().await
    }
}

/// Un review pedido a un agente, como lo ve la UI.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    id: String,
    agent: String,
    /// Dibuja la arquitectura, en vez de hacer un review.
    architecture: bool,
    started_at: String,
    /// running | done | failed | cancelled
    status: &'static str,
    summary: String,
    comments: usize,
    skipped: usize,
}
struct RunTask {
    pr: PrRef,
    run: Run,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
}

pub struct App {
    handle: AppHandle,
    store: Store,
    conn: Arc<Connections>,
    syncer: Syncer<Arc<Connections>>,
    /// Lo último que trajo el inbox, para saber qué PR es cada worktree.
    inbox: Mutex<Vec<PrListItem>>,
    active: Mutex<Option<PrRef>>,
    runs: Mutex<Vec<RunTask>>,
    login: Mutex<Option<PendingLogin>>,
}
type Shared = Arc<App>;

/// Alguien está entrando desde el navegador.
struct PendingLogin {
    host: Option<String>,
    task: tauri::async_runtime::JoinHandle<()>,
    done: Option<tokio::sync::oneshot::Receiver<Result<()>>>,
}

#[derive(Serialize)]
struct InboxGroup {
    title: String,
    items: Vec<PrListItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}
#[derive(Serialize)]
struct WorktreeItem {
    #[serde(flatten)]
    worktree: Worktree,
    repos: Vec<String>,
    pr: Option<PrListItem>,
}
#[derive(Deserialize)]
struct EditorTarget {
    #[serde(rename = "ref")]
    pr: Option<PrRef>,
    dir: Option<String>,
    path: Option<String>,
    line: Option<u32>,
}
#[derive(Deserialize)]
struct OpPatch {
    body: Option<String>,
    status: Option<Status>,
}

fn args<T: DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).context("Invalid call")
}
fn one<T: DeserializeOwned>(v: Value) -> Result<T> {
    args::<(T,)>(v).map(|a| a.0)
}

impl App {
    fn emit(&self, event: Value) {
        let _ = self.handle.emit_to("main", "event", event);
    }
    fn changed(&self, r: &PrRef) {
        self.emit(json!({ "type": "pr", "ref": r }));
    }
    fn sync_error(&self, r: &PrRef, e: &anyhow::Error) {
        self.emit(json!({ "type": "syncError", "ref": r, "message": e.to_string() }));
    }

    async fn sync(&self, r: &PrRef) -> Result<()> {
        self.syncer.sync(r).await?;
        self.changed(r);
        Ok(())
    }
    /// El código alrededor de cada thread es solo contexto para el agente: va por atrás y puede fallar.
    fn cache_code(self: &Shared, r: PrRef) {
        let app = self.clone();
        tauri::async_runtime::spawn(async move {
            let _ = app.syncer.cache_thread_files(&r).await;
        });
    }
    /// Ya está en disco: la red va por atrás.
    fn flush(self: &Shared, r: PrRef) {
        self.changed(&r);
        if self.conn.gh(&r.repo).is_none() {
            return;
        }
        let app = self.clone();
        tauri::async_runtime::spawn(async move {
            match app.syncer.flush(&r).await {
                Ok(()) => {
                    let _ = app.syncer.cache_thread_files(&r).await;
                }
                Err(e) => app.sync_error(&r, &e),
            }
            app.changed(&r);
        });
    }

    fn view(&self, r: &PrRef) -> Value {
        let Some(snapshot) = self.store.snapshot(r) else { return Value::Null };
        let stuck: Vec<Op> = self
            .store
            .ops(r)
            .into_iter()
            .filter(|o| {
                o.status == Status::Failed && matches!(o.action, Action::Comment { .. } | Action::Resolve { .. })
            })
            .collect();
        json!({ "snapshot": snapshot, "threads": self.store.threads(r), "stuck": stuck })
    }

    async fn login(&self, raw_host: &str, token: &str) -> Result<Value> {
        let (host, token) = (normalize_host(raw_host), token.trim());
        if host.as_deref().is_some_and(|h| !is_host(h)) {
            bail!("That server is not valid. Enter just its name, for example github.mycompany.com");
        }
        if !token.is_empty() {
            GitHub::new(token, host.as_deref())?.viewer().await?; // valida antes de guardar
            auth::save_token(host.as_deref(), token).await?;
        }
        self.conn.connect_host(host.clone()).await;
        let account = self.conn.sessions.lock().unwrap()[&host].account.clone();
        let mut hosts = self.store.settings().hosts;
        let known = host.as_ref().is_none_or(|h| hosts.contains(h));
        if account.viewer.is_none() {
            if !known {
                self.conn.sessions.lock().unwrap().remove(&host);
            }
            let name = host.as_deref().unwrap_or(DOTCOM);
            bail!(account.error.unwrap_or_else(|| format!(
                "No gh session found for {name}. Run `gh auth login --hostname {name}` or paste a token."
            )));
        }
        if !known {
            hosts.extend(host);
            self.store.save_settings(json!({ "hosts": hosts }))?;
        }
        Ok(self.conn.state().await)
    }
    async fn start_login(&self, raw_host: &str) -> Result<Value> {
        let host = normalize_host(raw_host);
        if host.as_deref().is_some_and(|h| !is_host(h)) {
            bail!("That server is not valid. Enter just its name, for example github.mycompany.com");
        }
        self.cancel_login();
        let login = auth::BrowserLogin::start(host.as_deref()).await?;
        let out = json!({ "code": login.code, "url": login.url });
        let (tx, done) = tokio::sync::oneshot::channel();
        let task = tauri::async_runtime::spawn(async move {
            let _ = tx.send(login.finish().await);
        });
        *self.login.lock().unwrap() = Some(PendingLogin { host, task, done: Some(done) });
        Ok(out)
    }
    /// null si se canceló.
    async fn finish_login(&self) -> Result<Value> {
        let pending = self.login.lock().unwrap().as_mut().and_then(|l| Some((l.host.clone(), l.done.take()?)));
        let Some((host, done)) = pending else { return Ok(Value::Null) };
        let Ok(result) = done.await else { return Ok(Value::Null) };
        self.login.lock().unwrap().take();
        result?;
        auth::forget_token(host.as_deref()).await; // si no, seguiría ganando el que estaba guardado
        self.login(host.as_deref().unwrap_or(""), "").await
    }
    fn cancel_login(&self) {
        if let Some(l) = self.login.lock().unwrap().take() {
            l.task.abort();
        }
    }
    async fn logout(&self, host: Option<String>) -> Result<Value> {
        auth::forget_token(host.as_deref()).await;
        let hosts: Vec<String> = self.store.settings().hosts.into_iter().filter(|h| Some(h) != host.as_ref()).collect();
        self.store.save_settings(json!({ "hosts": hosts }))?;
        self.conn.sessions.lock().unwrap().remove(&host);
        Ok(self.conn.connect().await)
    }

    /// Los repos de todas las cuentas; con texto, los busca en cada servidor.
    async fn repos(&self, q: Option<String>) -> Value {
        let found = join_all(self.conn.live().into_iter().map(|(host, gh)| {
            let q = &q;
            async move {
                let out = match q {
                    Some(q) => gh.find_repos(q).await,
                    None => gh.repos().await,
                };
                let (items, error) =
                    out.map_or_else(|e| (vec![], Some(e.to_string())), |(items, e)| (items, e.map(|e| e.to_string())));
                (items, error.map(|e| format!("{}: {e}", host.as_deref().unwrap_or(DOTCOM))))
            }
        }))
        .await;
        let (items, errors): (Vec<_>, Vec<_>) = found.into_iter().unzip();
        let mut items: Vec<RepoItem> = items.into_iter().flatten().collect();
        if q.is_none() {
            items.sort_by(|a, b| b.pushed_at.cmp(&a.pushed_at));
        }
        json!({ "items": items, "errors": errors.into_iter().flatten().collect::<Vec<_>>() })
    }
    async fn repo_prs(&self, r: &RepoRef, state: &str, text: &str) -> Result<Value> {
        let state = match state {
            "open" => "is:open",
            "merged" => "is:merged",
            "closed" => "is:closed is:unmerged",
            _ => "",
        };
        let (items, total) = self
            .conn
            .github(r)?
            .search_count(&format!("is:pr sort:updated-desc repo:{}/{} {state} {}", r.owner, r.repo, text.trim()))
            .await?;
        Ok(json!({ "items": items, "total": total }))
    }

    async fn inbox(&self) -> Vec<InboxGroup> {
        let live = self.conn.live();
        let repos: Vec<RepoRef> = self.store.settings().repos.iter().filter_map(|r| RepoRef::parse(r)).collect();
        let mut searches = vec![];
        for (host, gh) in &live {
            let place =
                if live.len() > 1 { format!(" · {}", host.as_deref().unwrap_or(DOTCOM)) } else { String::new() };
            for (title, q) in [
                ("Waiting for your review", "is:open review-requested:@me"),
                ("Your PRs", "is:open author:@me"),
                ("Already reviewed", "is:open reviewed-by:@me -author:@me"),
            ] {
                searches.push((gh, format!("{title}{place}"), q.to_string()));
            }
            searches.extend(
                repos
                    .iter()
                    .filter(|r| r.host == *host)
                    .map(|r| (gh, r.key(), format!("is:open repo:{}/{}", r.owner, r.repo))),
            );
        }
        let groups = join_all(searches.into_iter().map(|(gh, title, q)| async move {
            match gh.search(&format!("is:pr archived:false sort:updated-desc {q}")).await {
                Ok(items) => InboxGroup { title, items, error: None },
                Err(e) => InboxGroup { title, items: vec![], error: Some(e.to_string()) },
            }
        }))
        .await;
        let waiting =
            groups.iter().filter(|g| g.title.starts_with("Waiting")).map(|g| g.items.len() as i64).sum::<i64>();
        if let Some(w) = self.handle.get_webview_window("main") {
            let _ = w.set_badge_count((waiting > 0).then_some(waiting));
        }
        *self.inbox.lock().unwrap() = groups.iter().flat_map(|g| g.items.clone()).collect();
        groups
    }

    async fn pick(&self, title: &str, folder: bool) -> Option<PathBuf> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let dialog = self.handle.dialog().file().set_title(title);
        let done = move |p: Option<tauri_plugin_dialog::FilePath>| {
            let _ = tx.send(p);
        };
        if folder {
            dialog.pick_folder(done)
        } else {
            dialog.pick_file(done)
        }
        rx.await.ok()??.into_path().ok()
    }
    async fn link_folder(&self) -> Result<Value> {
        let Some(dir) = self.pick("Choose a repo, or the folder that contains your repos", true).await else {
            return Ok(Value::Null);
        };
        let found = find_checkouts(&dir).await;
        let mut checkouts = self.store.settings().checkouts;
        checkouts.extend(found.clone());
        Ok(
            json!({ "settings": self.store.save_settings(json!({ "checkouts": checkouts }))?, "found": found.keys().collect::<Vec<_>>() }),
        )
    }

    async fn worktrees(&self) -> Vec<WorktreeItem> {
        let mut by_dir: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (repo, dir) in self.store.settings().checkouts {
            by_dir.entry(dir).or_default().push(repo);
        }
        let open: Vec<PrListItem> = self
            .inbox
            .lock()
            .unwrap()
            .iter()
            .cloned()
            .chain(self.store.list_prs().into_iter().map(|s| s.item))
            .filter(|p| p.state == "OPEN")
            .collect();
        let all = by_dir.into_values().map(|repos| {
            let open = &open;
            async move {
                let Some(checkout) = RepoRef::parse(&repos[0]).and_then(|r| self.conn.checkout(&r)) else {
                    return vec![];
                };
                let mine: Vec<&PrListItem> =
                    open.iter().filter(|p| repos.contains(&p.pr.repo.key().to_lowercase())).collect();
                let (checkout, mine, repos) = (&checkout, &mine, &repos);
                join_all(checkout.worktrees().await.unwrap_or_default().into_iter().map(|worktree| async move {
                    let mut pr = mine.iter().find(|p| Some(&p.head_ref) == worktree.branch.as_ref()).copied();
                    // El branch de un agente que salió del PR también es de ese PR.
                    for p in mine {
                        if pr.is_none() && checkout.is_ancestor(&p.head_sha, &worktree.head).await {
                            pr = Some(p);
                        }
                    }
                    WorktreeItem { pr: pr.cloned(), repos: repos.clone(), worktree }
                }))
                .await
            }
        });
        let mut all: Vec<_> = join_all(all).await.into_iter().flatten().collect();
        all.sort_by(|a, b| b.worktree.date.cmp(&a.worktree.date));
        all
    }
    async fn find_pr(&self, repos: Vec<String>, branch: &str) -> Result<Option<PrListItem>> {
        let mut hits = vec![];
        for r in repos.iter().filter_map(|r| RepoRef::parse(r)) {
            if let Some(gh) = self.conn.gh(&r) {
                let q =
                    format!("is:pr repo:{}/{} head:\"{}\" sort:updated-desc", r.owner, r.repo, branch.replace('"', ""));
                hits.extend(gh.search(&q).await?.into_iter().filter(|p| p.head_ref == branch));
            }
        }
        Ok(hits.iter().position(|p| p.state == "OPEN").or((!hits.is_empty()).then_some(0)).map(|i| hits.swap_remove(i)))
    }

    async fn open_in_editor(&self, at: EditorTarget) -> Result<()> {
        let dir = match (at.dir, at.pr) {
            (Some(dir), _) => dir,
            (None, Some(r)) => {
                let c = self.conn.checkout(&r.repo).context("That repo is not linked to a folder")?;
                let branch = self.store.snapshot(&r).map(|s| s.item.head_ref);
                c.worktrees()
                    .await?
                    .into_iter()
                    .find(|w| w.branch.is_some() && w.branch == branch)
                    .map_or_else(|| c.dir.to_string_lossy().into_owned(), |w| w.dir)
            }
            _ => bail!("Invalid path"),
        };
        let path = at.path.unwrap_or_default();
        if !Path::new(&dir).is_absolute() || path.split('/').any(|p| p == "..") {
            bail!("Invalid path");
        }
        let file = if path.is_empty() { dir } else { format!("{}/{path}", dir.trim_end_matches('/')) };
        let editor = self.store.settings().editor;
        // En Linux el link idea:// solo anda con Toolbox: si está el comando del editor, mejor ese.
        if cfg!(target_os = "linux")
            && let Some(program) = shell::find(if editor == "vscode" { "code" } else { &editor }).await
        {
            let mut c = tokio::process::Command::new(program);
            match (editor.as_str(), at.line) {
                ("idea", Some(l)) => c.args(["--line", &l.to_string(), &file]),
                (_, Some(l)) => c.args(["-g", &format!("{file}:{l}")]),
                _ => c.arg(&file),
            };
            c.env("PATH", shell::path().await).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            c.spawn().context("Could not open the editor")?;
            return Ok(());
        }
        let url = if editor == "idea" {
            let mut u = Url::parse("idea://open")?;
            u.query_pairs_mut().append_pair("file", &file).extend_pairs(at.line.map(|l| ("line", l.to_string())));
            u.to_string().replace('+', "%20")
        } else {
            let mut u = Url::from_file_path(&file).map_err(|()| anyhow!("Invalid path"))?.to_string().replacen(
                "file://",
                &format!("{editor}://file"),
                1,
            );
            if let Some(l) = at.line {
                u += &format!(":{l}")
            }
            u
        };
        self.handle
            .opener()
            .open_url(url, None::<&str>)
            .map_err(|_| anyhow!("Could not open the editor. Check which one is selected in Settings."))
    }

    async fn file(&self, r: PrRef, base: String, head: String, f: ChangedFile) -> Result<Value> {
        let original = async {
            if f.status == FileStatus::Added {
                Ok(String::new())
            } else {
                self.syncer.content(&r, &base, &f.old_path).await
            }
        };
        let modified = async {
            if f.status == FileStatus::Removed {
                return Ok(String::new());
            }
            let Some(dir) = head.strip_prefix(WORKTREE) else { return self.syncer.content(&r, &head, &f.path).await };
            let c = self.conn.checkout(&r.repo).context("That repo is not linked to a folder")?;
            if !c.worktrees().await?.iter().any(|w| w.dir == dir) {
                bail!("That worktree no longer exists");
            }
            read_worktree(Path::new(dir), &f.path)
        };
        let (original, mut modified) = try_join(original, modified).await?;
        if original.contains('\0') || modified.contains('\0') {
            return Ok(json!({ "original": "", "modified": "", "binary": true }));
        }
        // autocrlf: git guarda LF aunque en el disco haya CRLF.
        if head.starts_with(WORKTREE) && !original.is_empty() && !original.contains("\r\n") {
            modified = modified.replace("\r\n", "\n");
        }
        Ok(json!({ "original": original, "modified": modified, "binary": false }))
    }

    async fn refresh_context(&self, r: &RepoRef) -> Result<Vec<Document>> {
        let checkout = self.conn.checkout(r);
        context::refresh(&self.store, r, |repo| self.conn.gh(repo), checkout.as_ref().map(|c| c.dir.as_path())).await
    }
    async fn set_context(&self, r: &RepoRef, sources: Vec<String>) -> Result<Vec<Document>> {
        let mut all = self.store.settings().context;
        let mut seen = HashSet::new();
        let sources: Vec<String> =
            sources.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty() && seen.insert(s.clone())).collect();
        all.insert(r.key().to_lowercase(), sources);
        self.store.save_settings(json!({ "context": all }))?;
        self.refresh_context(r).await
    }

    fn runs(&self, r: &PrRef) -> Vec<Run> {
        self.runs.lock().unwrap().iter().filter(|t| t.pr == *r).map(|t| t.run.clone()).collect()
    }
    /// Lanza un review por agente, todos sobre la misma copia del código.
    fn start_review(self: &Shared, r: PrRef, req: review::Request) -> Result<()> {
        let snap = self.store.require_snapshot(&r)?;
        let checkout =
            self.conn.checkout(&r.repo).context("Link this repo to its local folder first: agents need the code.")?;
        if req.agents.is_empty() {
            bail!("Choose at least one agent");
        }
        let (app, pr, architecture) = (self.clone(), r.clone(), req.architecture);
        let shared = async move {
            let docs = app.refresh_context(&pr.repo).await.unwrap_or_default();
            let ws = Workspace::prepare(&app.store, &snap, &checkout, &docs).await.map_err(|e| format!("{e:#}"))?;
            if architecture {
                ws.add_commits(&snap, &checkout).await.map_err(|e| format!("{e:#}"))?;
            }
            Ok::<_, String>(Arc::new((ws, snap)))
        };
        let shared = futures::FutureExt::shared(futures::FutureExt::boxed(shared));
        let mut runs = self.runs.lock().unwrap();
        for agent in &req.agents {
            let same = |t: &RunTask| t.pr == r && t.run.agent == *agent && t.run.architecture == architecture;
            if runs.iter().any(|t| same(t) && t.run.status == "running") {
                continue;
            }
            runs.retain(|t| !same(t)); // el pedido nuevo reemplaza al anterior
            let run = Run {
                id: random_id::<6>(),
                agent: agent.clone(),
                architecture,
                started_at: drafty_core::store::iso(chrono::Utc::now()),
                status: "running",
                summary: String::new(),
                comments: 0,
                skipped: 0,
            };
            let (app, shared, req, agent, id, pr) =
                (self.clone(), shared.clone(), req.clone(), agent.clone(), run.id.clone(), r.clone());
            let task = tauri::async_runtime::spawn(async move {
                let result = match shared.await {
                    Ok(x) => review::run(&app.store, &x.1, &x.0, &agent, &req).await,
                    Err(e) => Err(anyhow!(e)),
                };
                app.finish_run(&pr, &id, result);
            });
            runs.push(RunTask { pr: r.clone(), run, task: Some(task) });
        }
        drop(runs);
        self.emit(json!({ "type": "runs", "ref": r }));
        Ok(())
    }
    fn finish_run(&self, r: &PrRef, id: &str, result: Result<review::Outcome>) {
        let mut runs = self.runs.lock().unwrap();
        let Some(t) = runs.iter_mut().find(|t| t.run.id == id) else { return };
        t.task = None;
        match result {
            Ok(o) => {
                (t.run.status, t.run.summary, t.run.comments, t.run.skipped) =
                    ("done", o.summary, o.comments, o.skipped)
            }
            Err(e) => (t.run.status, t.run.summary) = ("failed", format!("{e:#}")),
        }
        let run = t.run.clone();
        drop(runs);
        self.emit(json!({ "type": "runs", "ref": r }));
        self.changed(r);
        let body = if run.architecture {
            if run.status == "done" { "The architecture is drawn" } else { "Could not draw the architecture" }.into()
        } else if run.status == "done" {
            format!("Review finished: {} comment{}", run.comments, if run.comments == 1 { "" } else { "s" })
        } else {
            "The review failed".into()
        };
        self.notify(&format!("{} · {}", run.agent.trim_start_matches("custom:"), r.key()), &body);
    }
    /// Si está corriendo lo corta; si ya terminó, lo saca de la lista.
    fn stop_run(&self, id: &str) {
        let mut runs = self.runs.lock().unwrap();
        let Some(i) = runs.iter().position(|t| t.run.id == id) else { return };
        let r = runs[i].pr.clone();
        match runs[i].task.take() {
            Some(task) => {
                task.abort();
                runs[i].run.status = "cancelled"
            }
            None => {
                runs.remove(i);
            }
        }
        drop(runs);
        self.emit(json!({ "type": "runs", "ref": r }));
    }

    fn notify(&self, title: &str, body: &str) {
        let focused = self.handle.get_webview_window("main").is_some_and(|w| w.is_focused().unwrap_or(false));
        if !focused {
            let _ = self
                .handle
                .notification()
                .builder()
                .title(title)
                .body(body.chars().take(180).collect::<String>())
                .show();
        }
    }
    fn agent_setup(&self) -> Result<Value> {
        // Un AppImage corre desde una carpeta temporal: el path que sirve mañana es el del propio AppImage.
        let exe = std::env::var("APPIMAGE")
            .or_else(|_| anyhow::Ok(std::env::current_exe()?.to_string_lossy().into_owned()))?;
        let q = format!("'{}'", exe.replace('\'', r"'\''"));
        Ok(json!({
            "cli": format!("sudo ln -sf {q} /usr/local/bin/drafty"), "claude": format!("claude mcp add --scope user drafty -- {q} mcp"), "codex": format!("codex mcp add drafty -- {q} mcp"),
            "json": serde_json::to_string_pretty(&json!({ "mcpServers": { "drafty": { "command": exe, "args": ["mcp"] } } }))?,
        }))
    }
    fn open_external(&self, url: &str) -> Result<()> {
        if Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https")) {
            self.handle.opener().open_url(url, None::<&str>)?;
        }
        Ok(())
    }
}

/// Todo lo que la UI le puede pedir a la app: `Api` en `src/shared/api.ts`.
async fn call(app: &Shared, method: &str, a: Value) -> Result<Value> {
    let (store, me) = (&app.store, |r: &PrRef| app.conn.me(r));
    macro_rules! write {
        ($r:expr, $done:expr) => {{
            let out = $done?;
            app.flush($r);
            out
        }};
    }
    Ok(match method {
        "state" => {
            let connected = app.conn.sessions.lock().unwrap().values().any(|s| s.account.viewer.is_some());
            if connected { app.conn.state().await } else { app.conn.connect().await }
        }
        "login" => {
            let (host, token): (String, String) = args(a)?;
            app.login(&host, &token).await?
        }
        "startLogin" => {
            let host: String = one(a)?;
            app.start_login(&host).await?
        }
        "finishLogin" => app.finish_login().await?,
        "cancelLogin" => {
            app.cancel_login();
            Value::Null
        }
        "logout" => app.logout(one(a)?).await?,
        "saveSettings" => {
            let s = store.save_settings(one(a)?)?;
            app.handle.set_theme(theme(&s));
            json!(s)
        }
        "repos" => app.repos(None).await,
        "findRepos" => app.repos(Some(one(a)?)).await,
        "repoPrs" => {
            let (r, state, text): (RepoRef, String, String) = args(a)?;
            app.repo_prs(&r, &state, &text).await?
        }
        "inbox" => json!(app.inbox().await),
        "linkFolder" => app.link_folder().await?,
        "worktrees" => json!(app.worktrees().await),
        "findPr" => {
            let (repos, branch): (_, String) = args(a)?;
            json!(app.find_pr(repos, &branch).await?)
        }
        "local" => {
            let r: PrRef = one(a)?;
            match (app.conn.checkout(&r.repo), store.snapshot(&r)) {
                (Some(c), Some(s)) => json!(c.local_changes(&r.repo, &s.item.head_ref, &s.item.head_sha).await?),
                _ => Value::Null,
            }
        }
        "openInEditor" => json!(app.open_in_editor(one(a)?).await?),
        "cached" => app.view(&one(a)?),
        "open" => {
            let r: PrRef = one(a)?;
            *app.active.lock().unwrap() = Some(r.clone());
            app.sync(&r).await?;
            app.cache_code(r.clone());
            app.view(&r)
        }
        "leave" => {
            *app.active.lock().unwrap() = None;
            Value::Null
        }
        "range" => {
            let (r, base, head): (PrRef, String, String) = args(a)?;
            json!(app.syncer.range(&r, &base, &head).await?)
        }
        "history" => {
            let (r, path): (PrRef, String) = args(a)?;
            json!(app.syncer.history(&r, &path).await?)
        }
        "architecture" => json!(store.architecture(&one(a)?)),
        "file" => {
            let (r, base, head, f) = args(a)?;
            app.file(r, base, head, f).await?
        }
        "addThread" => {
            let (r, t): (PrRef, ThreadInput) = args(a)?;
            json!(write!(r.clone(), store.add_thread(&r, t, &me(&r))))
        }
        "reply" => {
            let (r, id, body): (PrRef, String, String) = args(a)?;
            json!(write!(r.clone(), store.reply(&r, &id, &body, &me(&r))))
        }
        "resolve" => {
            let (r, id, resolved): (PrRef, String, bool) = args(a)?;
            json!(write!(r.clone(), store.resolve(&r, &id, resolved, &me(&r))))
        }
        "comment" => {
            let (r, body): (PrRef, String) = args(a)?;
            json!(write!(r.clone(), store.add_comment(&r, &body, &me(&r))))
        }
        "editOp" => {
            let (r, id, p): (PrRef, String, OpPatch) = args(a)?;
            json!(write!(r.clone(), store.edit_op(&r, &id, p.body, p.status)))
        }
        "discard" => {
            let (r, id): (PrRef, String) = args(a)?;
            json!(write!(r.clone(), store.discard(&r, &id)))
        }
        "retry" => {
            let (r, id): (PrRef, String) = args(a)?;
            app.syncer.retry(&r, &id).await?;
            app.changed(&r);
            Value::Null
        }
        "submitReview" => {
            let (r, event, body, sha): (PrRef, ReviewEvent, String, String) = args(a)?;
            app.syncer.submit_review(&r, event, &body, &sha).await?;
            app.changed(&r);
            Value::Null
        }
        "setViewed" => {
            let (r, path, viewed): (PrRef, String, bool) = args(a)?;
            json!(app.syncer.set_viewed(&r, &path, viewed).await?)
        }
        "reviewers" => json!(review::reviewers(&store.settings()).await),
        "startReview" => {
            let (r, req) = args(a)?;
            json!(app.start_review(r, req)?)
        }
        "runs" => json!(app.runs(&one(a)?)),
        "stopRun" => {
            let id: String = one(a)?;
            app.stop_run(&id);
            Value::Null
        }
        "context" => json!(context::cached(store, &one::<PrRef>(a)?.repo)),
        "setContext" => {
            let (r, sources): (PrRef, Vec<String>) = args(a)?;
            json!(app.set_context(&r.repo, sources).await?)
        }
        "pickContext" => json!(app.pick("Choose a document or a folder of docs", one(a)?).await),
        "fonts" => json!(tokio::task::spawn_blocking(fonts).await?),
        "agentSetup" => app.agent_setup()?,
        "openExternal" => {
            let url: String = one(a)?;
            json!(app.open_external(&url)?)
        }
        "copy" => {
            let text: String = one(a)?;
            json!(app.handle.clipboard().write_text(text)?)
        }
        _ => bail!("Unknown call: {method}"),
    })
}
#[tauri::command(rename = "call")]
async fn call_command(app: State<'_, Shared>, method: String, args: Value) -> Result<Value, String> {
    call(&app, &method, args).await.map_err(|e| format!("{e:#}"))
}

/// Lo que un agente escribe con la CLI o el MCP entra por acá.
fn watch_agents(app: &Shared) -> Result<impl Watcher + use<>> {
    let base = app.store.root.join("prs").canonicalize()?; // FSEvents informa el path real
    let mut seen: HashSet<PathBuf> = app
        .store
        .list_prs()
        .iter()
        .flat_map(|s| {
            let (r, app) = (&s.item.pr, &app);
            app.store.ops(r).into_iter().map(|o| PathBuf::from(format!("{}/{}", r.key(), o.id))).collect::<Vec<_>>()
        })
        .collect();
    let (app, root) = (app.clone(), base.clone());
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        if matches!(event.kind, notify::EventKind::Access(_)) {
            return;
        }
        for path in event.paths.iter().filter(|p| p.extension().is_some_and(|x| x == "json")) {
            let Some((r, rest)) = path.strip_prefix(&root).ok().and_then(ref_from_path) else { continue };
            let [dir, name] = rest.as_slice() else { continue };
            if dir != "ops" {
                continue;
            }
            app.changed(&r);
            let Some(op) = app.store.ops(&r).into_iter().find(|o| name.strip_suffix(".json") == Some(&o.id)) else {
                continue;
            };
            if !op.author.is_agent() {
                continue;
            }
            // Con error ya anotado espera al próximo poll; si no, cada reintento dispararía otro.
            if op.status == Status::Queued && op.error.is_none() {
                app.flush(r.clone());
            }
            let new = seen.insert(PathBuf::from(format!("{}/{}", r.key(), op.id)));
            // Un review entero avisa una sola vez, cuando termina.
            if let (true, Action::Reply { body, .. }) = (new, &op.action) {
                app.notify(&format!("{} · {}", op.author.name, r.key()), body);
            }
        }
    })?;
    watcher.watch(&base, RecursiveMode::Recursive)?;
    Ok(watcher)
}

async fn poll(app: Shared) {
    loop {
        tokio::time::sleep(POLL).await;
        let active = app.active.lock().unwrap().clone();
        for pr in app.store.list_prs().into_iter().map(|s| s.item.pr) {
            let wanted = active.as_ref() == Some(&pr) || app.store.ops(&pr).iter().any(|o| o.status == Status::Queued);
            if wanted && app.conn.gh(&pr.repo).is_some() {
                match app.sync(&pr).await {
                    Ok(()) => app.cache_code(pr),
                    Err(e) => app.sync_error(&pr, &e),
                }
            }
        }
    }
}

/// Las familias instaladas, por orden alfabético.
fn fonts() -> Vec<Value> {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();
    let mut all: BTreeMap<String, bool> = BTreeMap::new();
    for face in db.faces() {
        // Las que empiezan con punto son internas de macOS.
        if let Some((name, _)) = face.families.first().filter(|(n, _)| !n.starts_with('.')) {
            *all.entry(name.clone()).or_default() |= face.monospaced;
        }
    }
    all.into_iter().map(|(name, mono)| json!({ "name": name, "mono": mono })).collect()
}

fn theme(s: &Settings) -> Option<Theme> {
    match s.theme.as_str() {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    }
}
#[cfg(target_os = "macos")]
fn show(handle: &AppHandle) {
    if let Some(w) = handle.get_webview_window("main") {
        let _ = w.show().and_then(|()| w.unminimize()).and_then(|()| w.set_focus());
    }
}

fn create_window(handle: &AppHandle) -> tauri::Result<()> {
    let external = handle.clone();
    let open = move |url: &Url| {
        let _ = external.state::<Shared>().open_external(url.as_str());
    };
    let open_window = open.clone();
    let builder = WebviewWindowBuilder::new(handle, "main", WebviewUrl::default())
        .title("Drafty")
        .inner_size(1480.0, 940.0)
        .min_inner_size(900.0, 560.0)
        // Los links de un comentario se abren en el navegador, nunca adentro de la app.
        .on_navigation(move |url| {
            let own = url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost");
            if !own {
                open(url)
            }
            own
        })
        .on_new_window(move |url, _| {
            open_window(&url);
            tauri::webview::NewWindowResponse::Deny
        });
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(14.0, 20.0));
    builder.build().map(drop)
}

pub fn run() -> Result<()> {
    let store = Store::new(default_root()?);
    make_private_dir(&store.root.join("prs"))?;
    // Dos apps a la vez enviarían todo dos veces.
    let lock = std::fs::File::create(store.root.join("app.lock"))?;
    if lock.try_lock().is_err() {
        bail!("Drafty is already open");
    }
    review::clean_up(&store);

    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![call_command])
        .setup(move |t| {
            let conn =
                Arc::new(Connections { store: store.clone(), sessions: Mutex::default(), checkouts: Mutex::default() });
            let app: Shared = Arc::new(App {
                handle: t.handle().clone(),
                syncer: Syncer::new(store.clone(), conn.clone()),
                conn,
                inbox: Mutex::default(),
                active: Mutex::default(),
                runs: Mutex::default(),
                login: Mutex::default(),
                store,
            });
            t.handle().set_theme(theme(&app.store.settings()));
            t.manage(app.clone());
            t.manage(Mutex::new(watch_agents(&app)?));
            tauri::async_runtime::spawn(poll(app));
            create_window(t.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // En macOS cerrar la ventana no cierra la app: se vuelve a abrir desde el Dock.
            if let (true, WindowEvent::CloseRequested { api, .. }) = (cfg!(target_os = "macos"), event) {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())?
        .run(move |handle, event| {
            let _keep = &lock;
            match event {
                #[cfg(target_os = "macos")]
                RunEvent::Reopen { .. } => show(handle),
                RunEvent::Exit => {
                    // Los agentes corren en su propio grupo de procesos: hay que cortarlos a mano.
                    for t in handle.state::<Shared>().runs.lock().unwrap().iter_mut() {
                        if let Some(task) = t.task.take() {
                            task.abort()
                        }
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                _ => {}
            }
        });
    Ok(())
}
