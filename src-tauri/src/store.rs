//! El disco es la API entre la app y los agentes.
//!
//! ```text
//! <root>/prs/<owner>/<repo>/<n>/snapshot.json   foto de GitHub; la escribe solo la app
//! <root>/prs/<owner>/<repo>/<n>/ops/<id>.json   una acción por archivo; la crea cualquiera
//! <root>/prs/<owner>/<repo>/<n>/REVIEW.md       vista legible para agentes que solo leen archivos
//! <root>/prs/@<host>/<owner>/...                lo mismo, para GitHub Enterprise
//! <root>/blobs/...                              contenido de archivos por commit (inmutable)
//! ```
//!
//! Un archivo por acción y rename atómico: app, CLI y MCP escriben a la vez sin locks.
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result, anyhow, bail};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use sha1::{Digest, Sha1};

use crate::types::*;

pub fn default_root() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("DRAFTY_HOME").filter(|d| !d.is_empty()) {
        return Ok(dir.into());
    }
    Ok(root_in(&std::env::home_dir().context("Could not find your home folder")?))
}
pub fn root_in(home: &Path) -> PathBuf {
    let (root, old) = (home.join(".drafty"), home.join(".cotejo")); // el nombre anterior
    if !root.exists() && old.exists() {
        let _ = fs::rename(old, &root); // si falla, otro proceso ganó de mano
    }
    root
}

pub fn clean_agent_name(s: &str) -> String {
    let s: String = regex!(r"[^\w .-]").replace_all(s, "").chars().take(40).collect();
    if s.trim().is_empty() { "agent".into() } else { s.trim().into() }
}
pub fn with_agent_marker(body: &str, name: &str) -> String {
    format!("{body}\n\n<sub>🤖 {name} via Drafty</sub>\n<!-- drafty:agent={name} -->")
}
/// Devuelve el texto sin la marca, y qué agente lo escribió.
pub fn split_agent_marker(body: &str) -> (String, Option<String>) {
    // La app se llamó Cotejo: los comentarios que ya se publicaron con esa marca siguen valiendo.
    let Some(m) = regex!(r"\n*<!-- (?:drafty|cotejo):agent=([\w .-]{1,40}) -->\s*$").captures(body) else {
        return (body.into(), None);
    };
    let text = &body[..m.get(0).unwrap().start()];
    (regex!(r"\n*<sub>🤖 [^\n<]*</sub>\s*$").replace(text, "").into_owned(), Some(m[1].into()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
pub fn random_id<const N: usize>() -> String {
    hex(&rand::random::<[u8; N]>())
}
fn sha1_hex(s: &str) -> String {
    hex(&Sha1::digest(s.as_bytes()))
}

pub fn read_json<T: DeserializeOwned>(file: &Path) -> Option<T> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}
pub fn write_atomic(file: &Path, data: &[u8]) -> Result<()> {
    let dir = file.parent().context("path sin carpeta")?;
    make_private_dir(dir)?;
    let tmp = file.with_file_name(format!(
        "{}.{}.tmp",
        file.file_name().unwrap_or_default().to_string_lossy(),
        random_id::<4>()
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&tmp)?.write_all(data)?;
    fs::rename(&tmp, file).with_context(|| format!("Could not write {}", file.display()))
}
pub fn make_private_dir(dir: &Path) -> Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(dir).with_context(|| format!("Could not create {}", dir.display()))
}
pub fn write_json(file: &Path, x: &impl Serialize) -> Result<()> {
    write_atomic(file, &serde_json::to_vec_pretty(x)?)
}

pub fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}
/// ISO estrictamente creciente dentro del proceso, para que el orden de las ops sea estable.
fn stamp() -> String {
    static LAST: Mutex<i64> = Mutex::new(0);
    let mut last = LAST.lock().unwrap();
    *last = Utc::now().timestamp_millis().max(*last + 1);
    iso(DateTime::from_timestamp_millis(*last).unwrap_or_default())
}

// "@" no puede aparecer en un owner, así que no se confunde. El ":" del puerto va escapado.
pub fn repo_dir(base: PathBuf, r: &RepoRef) -> PathBuf {
    let base = match &r.host {
        Some(h) => base.join(format!("@{}", h.replace(':', "%3A"))),
        None => base,
    };
    base.join(&r.owner).join(&r.repo)
}
/// Inversa de `pr_dir`: path relativo a prs/ -> PR y lo que quede del path.
pub fn ref_from_path(rel: &Path) -> Option<(PrRef, Vec<String>)> {
    let mut parts = rel.iter().map(|p| p.to_string_lossy().into_owned()).peekable();
    let host = parts.next_if(|p| p.starts_with('@')).map(|p| p[1..].replace("%3A", ":"));
    let (owner, repo, number) = (parts.next()?, parts.next()?, parts.next()?.parse().ok()?);
    Some((PrRef { repo: RepoRef { host, owner, repo }, number }, parts.collect()))
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Local,
    Draft,
    Now,
}
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadInput {
    pub path: String,
    pub side: Side,
    pub line: u32,
    #[serde(default)]
    pub start_line: Option<u32>,
    pub body: String,
    pub mode: Mode,
}

#[derive(Clone, Debug)]
pub struct Store {
    pub root: PathBuf,
}

impl Store {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn pr_dir(&self, r: &PrRef) -> PathBuf {
        repo_dir(self.root.join("prs"), &r.repo).join(r.number.to_string())
    }

    pub fn settings(&self) -> Settings {
        read_json(&self.root.join("settings.json")).unwrap_or_default()
    }
    /// `patch` es un objeto con solo los campos que cambian.
    pub fn save_settings(&self, patch: Value) -> Result<Settings> {
        let mut all = serde_json::to_value(self.settings())?;
        if let (Value::Object(all), Value::Object(patch)) = (&mut all, patch) {
            all.extend(patch);
        }
        let next: Settings = serde_json::from_value(all)?;
        write_json(&self.root.join("settings.json"), &next)?;
        Ok(next)
    }

    pub fn list_prs(&self) -> Vec<Snapshot> {
        let ls = |d: &Path| -> Vec<PathBuf> {
            fs::read_dir(d).map(|es| es.flatten().map(|e| e.path()).collect()).unwrap_or_default()
        };
        let is_host_dir = |p: &PathBuf| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('@'));
        let root = self.root.join("prs");
        let (hosts, owners): (Vec<_>, Vec<_>) = ls(&root).into_iter().partition(is_host_dir);
        let mut out: Vec<Snapshot> = owners
            .into_iter()
            .chain(hosts.iter().flat_map(|h| ls(h)))
            .flat_map(|o| ls(&o))
            .flat_map(|r| ls(&r))
            .filter_map(|n| read_json(&n.join("snapshot.json")))
            .collect();
        out.sort_by(|a, b| b.item.updated_at.cmp(&a.item.updated_at));
        out
    }
    pub fn snapshot(&self, r: &PrRef) -> Option<Snapshot> {
        read_json(&self.pr_dir(r).join("snapshot.json"))
    }
    pub fn require_snapshot(&self, r: &PrRef) -> Result<Snapshot> {
        self.snapshot(r).context("This PR has not been synced yet")
    }
    pub fn save_snapshot(&self, s: &Snapshot) -> Result<()> {
        // `ops` tiene que existir de antes: en Linux, lo que se crea junto con su carpeta no le llega al que la mira.
        make_private_dir(&self.pr_dir(&s.item.pr).join("ops"))?;
        write_json(&self.pr_dir(&s.item.pr).join("snapshot.json"), s)?;
        self.render_markdown(&s.item.pr)
    }

    pub fn architecture(&self, r: &PrRef) -> Option<Architecture> {
        read_json(&self.pr_dir(r).join("architecture.json"))
    }
    pub fn save_architecture(&self, r: &PrRef, a: &Architecture) -> Result<()> {
        write_json(&self.pr_dir(r).join("architecture.json"), a)
    }

    pub fn ops(&self, r: &PrRef) -> Vec<Op> {
        let Ok(dir) = fs::read_dir(self.pr_dir(r).join("ops")) else { return vec![] };
        let mut ops: Vec<Op> = dir
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "json"))
            .filter_map(|p| read_json(&p))
            .collect();
        ops.sort_by(|a, b| (&a.created_at, &a.id).cmp(&(&b.created_at, &b.id)));
        ops
    }
    fn op_path(&self, r: &PrRef, id: &str) -> PathBuf {
        self.pr_dir(r).join("ops").join(format!("{id}.json"))
    }
    pub fn save_op(&self, r: &PrRef, op: &Op) -> Result<()> {
        write_json(&self.op_path(r, &op.id), op)
    }
    pub fn delete_op(&self, r: &PrRef, id: &str) -> Result<()> {
        match fs::remove_file(self.op_path(r, id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    fn add_op(&self, r: &PrRef, author: &Author, status: Status, action: Action) -> Result<String> {
        let id = format!("op_{}", random_id::<6>());
        self.save_op(
            r,
            &Op {
                id: id.clone(),
                created_at: stamp(),
                author: author.clone(),
                status,
                error: None,
                remote_id: None,
                action,
            },
        )?;
        self.render_markdown(r)?;
        Ok(id)
    }
    fn outgoing_status(&self, t: &Thread, author: &Author) -> Status {
        if t.visibility == Visibility::Local {
            Status::Local
        } else if author.is_agent() && self.settings().agent_replies == "approve" {
            Status::Held
        } else {
            Status::Queued
        }
    }

    pub fn add_thread(&self, r: &PrRef, t: ThreadInput, author: &Author) -> Result<String> {
        let snap = self.require_snapshot(r)?;
        self.add_thread_at(r, t, author, &snap)
    }
    /// `snap`: la foto a la que se refieren las líneas. Si ya entró otro push, el próximo sync las muda.
    pub fn add_thread_at(&self, r: &PrRef, t: ThreadInput, author: &Author, snap: &Snapshot) -> Result<String> {
        let thread_id = format!("t_{}", random_id::<4>());
        let status = match t.mode {
            Mode::Local => Status::Local,
            // Lo que abre un agente es una propuesta: entra al review recién cuando la persona la acepta.
            _ if author.is_agent() => Status::Held,
            Mode::Draft => Status::Draft,
            Mode::Now => Status::Queued,
        };
        let sha = if t.side == Side::Left { &snap.merge_base_sha } else { &snap.item.head_sha };
        self.add_op(
            r,
            author,
            status,
            Action::Thread(NewThread {
                thread_id: thread_id.clone(),
                path: t.path,
                side: t.side,
                line: t.line,
                start_line: t.start_line.filter(|s| *s != t.line),
                body: t.body,
                sha: sha.clone(),
                outdated: false,
            }),
        )?;
        Ok(thread_id)
    }

    pub fn reply(&self, r: &PrRef, thread_id: &str, body: &str, author: &Author) -> Result<Status> {
        let thread = self.thread(r, thread_id)?;
        let status = self.outgoing_status(&thread, author);
        self.add_op(r, author, status, Action::Reply { thread_id: thread.id, body: body.into() })?;
        Ok(status)
    }

    pub fn resolve(&self, r: &PrRef, thread_id: &str, resolved: bool, author: &Author) -> Result<()> {
        for o in self.ops(r) {
            if matches!(&o.action, Action::Resolve { thread_id: id, .. } if id == thread_id)
                && o.status != Status::Sending
            {
                self.delete_op(r, &o.id)?;
            }
        }
        let thread = self.thread(r, thread_id)?;
        if thread.resolved != resolved {
            self.add_op(
                r,
                author,
                self.outgoing_status(&thread, author),
                Action::Resolve { thread_id: thread.id, resolved },
            )?;
        }
        self.render_markdown(r)
    }

    pub fn add_comment(&self, r: &PrRef, body: &str, author: &Author) -> Result<()> {
        self.add_op(r, author, Status::Queued, Action::Comment { body: body.into() }).map(drop)
    }

    fn unsent(&self, r: &PrRef, id: &str) -> Result<Op> {
        self.ops(r)
            .into_iter()
            .find(|o| o.id == id && !matches!(o.status, Status::Sending | Status::Sent))
            .context("Already sent; it can't be changed from here")
    }
    /// Edita algo que todavía no salió.
    pub fn edit_op(&self, r: &PrRef, id: &str, new_body: Option<String>, status: Option<Status>) -> Result<()> {
        let mut o = self.unsent(r, id)?;
        if let Some(new) = new_body {
            match &mut o.action {
                Action::Thread(NewThread { body, .. }) | Action::Reply { body, .. } | Action::Comment { body } => {
                    *body = new
                }
                Action::Resolve { .. } => {}
            }
        }
        if let Some(s) = status {
            if !matches!(s, Status::Local | Status::Draft | Status::Queued) {
                bail!("Invalid status");
            }
            o.status = s;
        }
        self.save_op(r, &o)?;
        self.render_markdown(r)
    }
    /// Descarta algo que todavía no salió. Un thread se va con sus respuestas.
    pub fn discard(&self, r: &PrRef, id: &str) -> Result<()> {
        let o = self.unsent(r, id)?;
        if let Some(t) = o.as_thread() {
            for x in self.ops(r).iter().filter(|x| x.thread_id() == Some(&t.thread_id)) {
                self.delete_op(r, &x.id)?;
            }
        }
        self.delete_op(r, id)?;
        self.render_markdown(r)
    }

    pub fn threads(&self, r: &PrRef) -> Vec<Thread> {
        self.snapshot(r).map(|s| merge_threads(&s, &self.ops(r))).unwrap_or_default()
    }
    pub fn thread(&self, r: &PrRef, id: &str) -> Result<Thread> {
        self.threads(r).into_iter().find(|t| t.id == id).ok_or_else(|| anyhow!("No such thread: {id}"))
    }

    fn blob_path(&self, r: &RepoRef, sha: &str, path: &str) -> PathBuf {
        repo_dir(self.root.join("blobs"), r).join(sha.get(..12).unwrap_or(sha)).join(sha1_hex(path))
    }
    pub fn read_blob(&self, r: &RepoRef, sha: &str, path: &str) -> Option<String> {
        fs::read_to_string(self.blob_path(r, sha, path)).ok()
    }
    pub fn write_blob(&self, r: &RepoRef, sha: &str, path: &str, text: &str) -> Result<()> {
        write_atomic(&self.blob_path(r, sha, path), text.as_bytes())
    }

    pub fn render_markdown(&self, r: &PrRef) -> Result<()> {
        let Some(s) = self.snapshot(r) else { return Ok(()) };
        write_atomic(&self.pr_dir(r).join("REVIEW.md"), render_review(&s, &merge_threads(&s, &self.ops(r))).as_bytes())
    }
}

pub fn remote_thread_id(node_id: &str) -> String {
    format!("t_{}", &sha1_hex(node_id)[..8])
}

/// El id con el que se muestra cada thread de GitHub: el local si nació acá.
pub fn display_ids(s: &Snapshot) -> HashMap<&str, String> {
    let local: HashMap<&str, &str> = s.aliases.iter().map(|(l, r)| (r.as_str(), l.as_str())).collect();
    s.threads
        .iter()
        .map(|t| (t.id.as_str(), local.get(t.id.as_str()).map_or_else(|| remote_thread_id(&t.id), |l| l.to_string())))
        .collect()
}

/// Foto de GitHub + acciones locales = lo que se muestra. Función pura.
pub fn merge_threads(s: &Snapshot, ops: &[Op]) -> Vec<Thread> {
    let ids = display_ids(s);
    let mut seen = HashSet::new();
    let mut out: Vec<Thread> = s
        .threads
        .iter()
        .map(|t| Thread {
            id: ids[t.id.as_str()].clone(),
            path: t.path.clone(),
            side: t.side,
            line: t.line,
            start_line: t.start_line,
            original_line: t.original_line,
            resolved: t.resolved,
            outdated: t.outdated,
            visibility: Visibility::Github,
            awaits_agent: false,
            held_resolve: None,
            comments: t
                .comments
                .iter()
                .map(|c| {
                    seen.insert(c.id.as_str());
                    // El marcador solo vale en comentarios propios: cualquiera puede escribirlo en GitHub.
                    let (body, author) = match split_agent_marker(&c.body) {
                        (body, Some(agent)) if c.mine => (body, Author::agent(agent)),
                        _ => (c.body.clone(), Author::user(&c.login)),
                    };
                    Comment {
                        id: c.id.clone(),
                        author,
                        mine: c.mine,
                        body,
                        created_at: c.created_at.clone(),
                        sync: Status::Remote,
                        error: None,
                    }
                })
                .collect(),
        })
        .collect();

    for o in ops {
        if o.remote_id.as_deref().is_some_and(|id| seen.contains(id)) {
            continue;
        }
        let comment = || Comment {
            id: o.id.clone(),
            author: o.author.clone(),
            mine: true,
            body: o.body().unwrap_or_default().into(),
            created_at: o.created_at.clone(),
            sync: if o.status == Status::Sent { Status::Remote } else { o.status },
            error: o.error.clone(),
        };
        let existing = out.iter_mut().find(|t| Some(t.id.as_str()) == o.thread_id());
        match (&o.action, existing) {
            (Action::Thread(n), None) => out.push(Thread {
                id: n.thread_id.clone(),
                path: n.path.clone(),
                side: n.side,
                original_line: Some(n.line),
                line: (!n.outdated).then_some(n.line),
                start_line: n.start_line.filter(|_| !n.outdated),
                resolved: false,
                outdated: n.outdated,
                awaits_agent: false,
                held_resolve: None,
                visibility: match o.status {
                    Status::Local => Visibility::Local,
                    Status::Draft => Visibility::Draft,
                    Status::Held => Visibility::Proposed,
                    _ => Visibility::Github,
                },
                comments: vec![comment()],
            }),
            (Action::Reply { .. }, Some(t)) => t.comments.push(comment()),
            (Action::Resolve { resolved, .. }, Some(t)) => match o.status {
                Status::Held => t.held_resolve = Some(o.id.clone()),
                Status::Failed => {}
                _ => t.resolved = *resolved,
            },
            _ => {}
        }
    }
    // En un PR ajeno, una charla entre terceros no es para tu agente. En uno tuyo, sí.
    let own_pr = s.item.author == s.viewer;
    for t in &mut out {
        t.awaits_agent = !t.resolved && t.comments.last().is_some_and(|c| !c.author.is_agent() && (c.mine || own_pr));
    }
    out.sort_by(|a, b| (&a.path, a.line.unwrap_or(u32::MAX)).cmp(&(&b.path, b.line.unwrap_or(u32::MAX))));
    out
}

pub fn render_review(s: &Snapshot, threads: &[Thread]) -> String {
    let open: Vec<_> = threads.iter().filter(|t| !t.resolved).collect();
    let mut out = format!(
        "# {}: {}\n\nBranch `{}` → `{}` · head `{}` · sync {}\n\n{} open threads, {} waiting for a reply.\nTo reply: `drafty reply <thread> \"text\"`. No need to call GitHub.\n",
        s.item.pr.key(),
        s.item.title,
        s.item.head_ref,
        s.base_ref,
        s.item.head_sha.get(..10).unwrap_or_default(),
        s.synced_at,
        open.len(),
        open.iter().filter(|t| t.awaits_agent).count(),
    );
    for t in open {
        let line =
            t.line.map_or_else(|| format!("{} (outdated)", t.original_line.unwrap_or_default()), |l| l.to_string());
        out += &format!("\n## {} · {}:{line}{}\n", t.id, t.path, if t.awaits_agent { " · PENDING" } else { "" });
        for c in &t.comments {
            let role = if c.author.is_agent() {
                "agent"
            } else if c.mine {
                "reviewer"
            } else {
                "third party on GitHub"
            };
            out += &format!(
                "\n**{}** ({role}):\n\n{}\n",
                c.author.name,
                c.body.split('\n').map(|l| format!("> {l}")).collect::<Vec<_>>().join("\n")
            );
        }
    }
    out
}
