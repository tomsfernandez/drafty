//! Único que habla con GitHub. Baja la foto y drena la cola de ops, de a un PR por vez.
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use anyhow::{Result, anyhow, bail};
use futures::future::try_join;
use tokio::sync::OwnedMutexGuard;

use crate::checkout::Checkout;
use crate::github::{GitHub, GitHubError, ReviewEvent, ReviewThreadInput};
use crate::patch::relocate;
use crate::store::{Store, display_ids, with_agent_marker};
use crate::types::*;

fn outgoing_body(author: &Author, body: &str) -> String {
    if author.is_agent() { with_agent_marker(body, &author.name) } else { body.into() }
}
fn thread_input(o: &Op, t: &NewThread) -> ReviewThreadInput {
    ReviewThreadInput {
        path: t.path.clone(),
        side: t.side,
        line: t.line,
        start_line: t.start_line,
        start_side: t.start_line.map(|_| t.side),
        body: outgoing_body(&o.author, &t.body),
    }
}

/// De dónde salen el cliente y el repo local de cada PR.
pub trait Sources: Send + Sync {
    fn github(&self, r: &RepoRef) -> Result<GitHub>;
    fn checkout(&self, _: &RepoRef) -> Option<Arc<Checkout>> {
        None
    }
}

impl<T: Sources> Sources for Arc<T> {
    fn github(&self, r: &RepoRef) -> Result<GitHub> {
        (**self).github(r)
    }
    fn checkout(&self, r: &RepoRef) -> Option<Arc<Checkout>> {
        (**self).checkout(r)
    }
}

enum Sent {
    Ok,
    Failed,
    Offline,
}

pub struct Syncer<S> {
    store: Store,
    pub sources: S,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl<S: Sources> Syncer<S> {
    pub fn new(store: Store, sources: S) -> Self {
        Self { store, sources, locks: Mutex::default() }
    }
    async fn lock(&self, r: &PrRef) -> OwnedMutexGuard<()> {
        let lock = self.locks.lock().unwrap().entry(r.key()).or_default().clone();
        lock.lock_owned().await
    }
    fn gh(&self, r: &PrRef) -> Result<GitHub> {
        self.sources.github(&r.repo)
    }

    pub async fn sync(&self, r: &PrRef) -> Result<()> {
        let _guard = self.lock(r).await;
        // Una op que quedó "sending" es de una corrida que murió a mitad de camino.
        for o in self.store.ops(r).iter().filter(|o| o.status == Status::Sending) {
            self.fail(
                r,
                o,
                "The app closed while this was being sent. Check whether it reached GitHub before retrying.".into(),
            )?;
        }
        self.pull(r).await?;
        self.push(r).await
    }
    /// Solo empuja la cola (cuando un agente o la UI escribe algo).
    pub async fn flush(&self, r: &PrRef) -> Result<()> {
        let _guard = self.lock(r).await;
        self.push(r).await
    }

    async fn pull(&self, r: &PrRef) -> Result<()> {
        let s = self.gh(r)?.pull_request(r, self.store.snapshot(r)).await?;
        self.store.save_snapshot(&s)?;
        self.adopt_sent(r)?;
        self.sweep(r)?;
        self.reanchor(r).await
    }

    /// Entró un push: lo que todavía no está en GitHub se muda a la línea nueva.
    async fn reanchor(&self, r: &PrRef) -> Result<()> {
        let s = self.store.require_snapshot(r)?;
        for mut o in self.store.ops(r) {
            let (queued, sent) = (o.status == Status::Queued, o.status == Status::Sent);
            let Action::Thread(t) = &mut o.action else { continue };
            let (path, sha) = code_at(&s, t.side, &t.path);
            if sent || t.outdated || t.sha == sha {
                continue;
            }
            let (before, after) = try_join(self.content(r, &t.sha, &path), self.content(r, &sha, &path)).await?;
            match relocate(&before, &after, t.line, t.start_line) {
                Some((line, start_line)) => (t.line, t.start_line, t.sha) = (line, start_line, sha),
                None => {
                    t.outdated = true;
                    if queued {
                        (o.status, o.error) =
                            (Status::Failed, Some("The code changed before this was published".into()));
                    }
                }
            }
            self.store.save_op(r, &o)?;
        }
        self.store.render_markdown(r)
    }

    /// Borra las ops enviadas que ya aparecen en la foto.
    fn sweep(&self, r: &PrRef) -> Result<()> {
        let s = self.store.require_snapshot(r)?;
        let known: HashSet<&str> = s
            .threads
            .iter()
            .flat_map(|t| &t.comments)
            .map(|c| c.id.as_str())
            .chain(s.timeline.iter().map(|t| t.id.as_str()))
            .collect();
        for o in self.store.ops(r) {
            if o.status == Status::Sent && o.remote_id.as_deref().is_some_and(|id| known.contains(id)) {
                self.store.delete_op(r, &o.id)?;
            }
        }
        Ok(())
    }

    fn fail(&self, r: &PrRef, o: &Op, error: String) -> Result<()> {
        self.store.save_op(r, &Op { status: Status::Failed, error: Some(error), ..o.clone() })
    }

    async fn push(&self, r: &PrRef) -> Result<()> {
        let mut replied = false;
        let mut stuck = HashSet::new();
        for o in self.store.ops(r) {
            let thread_id = o.thread_id().map(String::from);
            if o.status == Status::Failed && matches!(o.action, Action::Reply { .. }) {
                stuck.extend(thread_id.clone());
            }
            if o.status != Status::Queued {
                continue;
            }
            let Some(snap) = self.store.snapshot(r) else { return Ok(()) };
            let remote = thread_id.as_deref().and_then(|id| remote_thread(&snap, id));
            if matches!(o.action, Action::Reply { .. } | Action::Resolve { .. })
                && (remote.is_none() || thread_id.as_ref().is_some_and(|id| stuck.contains(id)))
            {
                continue; // el thread todavía es draft, o hay algo trabado antes: se respeta el orden
            }
            match self.send(r, &o, snap, remote).await? {
                Sent::Ok => replied |= matches!(o.action, Action::Reply { .. }),
                Sent::Failed => stuck.extend(thread_id),
                Sent::Offline => break,
            }
        }
        if replied {
            // Lo enviado ya está a salvo; si esto falla, el próximo sync lo levanta.
            let _ = self.refresh_threads(r).await;
        }
        self.store.render_markdown(r)
    }

    /// Marca "sending" antes de salir; si el resultado es incierto queda "failed" y decide la persona.
    async fn send(&self, r: &PrRef, o: &Op, snap: Snapshot, remote: Option<String>) -> Result<Sent> {
        self.store.save_op(r, &Op { status: Status::Sending, error: None, ..o.clone() })?;
        match self.deliver(r, o, snap, remote.unwrap_or_default()).await {
            Ok(()) => Ok(Sent::Ok),
            Err(e) if e.downcast_ref::<GitHubError>().is_some_and(|e| e.not_sent) => {
                self.store.save_op(r, &Op { error: Some(e.to_string()), ..o.clone() })?;
                Ok(Sent::Offline)
            }
            Err(e) => {
                self.fail(r, o, e.to_string())?;
                Ok(Sent::Failed)
            }
        }
    }

    async fn deliver(&self, r: &PrRef, o: &Op, mut snap: Snapshot, remote: String) -> Result<()> {
        let gh = self.gh(r)?;
        let sent = |id: String| {
            self.store.save_op(r, &Op { status: Status::Sent, error: None, remote_id: Some(id), ..o.clone() })
        };
        match &o.action {
            Action::Thread(t) => {
                let review = gh
                    .submit_review(&snap.id, &snap.item.head_sha, ReviewEvent::Comment, "", &[thread_input(o, t)])
                    .await?;
                self.adopt(r, &gh, &review, std::slice::from_ref(o)).await
            }
            Action::Comment { body } => {
                let id = gh.add_comment(&snap.id, &outgoing_body(&o.author, body)).await?;
                sent(id.clone())?;
                snap.timeline.push(TimelineItem {
                    id,
                    kind: "comment".into(),
                    author: snap.viewer.clone(),
                    body: body.clone(),
                    created_at: o.created_at.clone(),
                    state: None,
                });
                self.store.save_snapshot(&snap)?;
                self.sweep(r)
            }
            Action::Reply { body, .. } => sent(gh.reply(&remote, &outgoing_body(&o.author, body)).await?),
            Action::Resolve { resolved, .. } => {
                gh.set_resolved(&remote, *resolved).await?;
                for t in snap.threads.iter_mut().filter(|t| t.id == remote) {
                    t.resolved = *resolved;
                }
                self.store.save_snapshot(&snap)?;
                self.store.delete_op(r, &o.id)
            }
        }
    }

    async fn refresh_threads(&self, r: &PrRef) -> Result<()> {
        let mut s = self.store.require_snapshot(r)?;
        s.threads = self.gh(r)?.threads(&s.id).await?;
        self.store.save_snapshot(&s)?;
        self.sweep(r)
    }

    /// La mutation no devuelve los ids de los threads: se buscan por el review recién creado.
    async fn adopt(&self, r: &PrRef, gh: &GitHub, review_id: &str, ops: &[Op]) -> Result<()> {
        for o in ops {
            self.store.save_op(
                r,
                &Op { status: Status::Sent, remote_id: Some(review_id.into()), error: None, ..o.clone() },
            )?;
        }
        let mut s = self.store.require_snapshot(r)?;
        let Ok(threads) = gh.threads(&s.id).await else { return Ok(()) }; // el próximo pull los adopta
        s.threads = threads;
        self.store.save_snapshot(&s)?;
        self.adopt_sent(r)
    }

    fn adopt_sent(&self, r: &PrRef) -> Result<()> {
        let mut s = self.store.require_snapshot(r)?;
        let mut taken: HashSet<String> = s.aliases.values().cloned().collect();
        let mut done = vec![];
        for o in self.store.ops(r).iter().filter(|o| o.status == Status::Sent) {
            let Some(n) = o.as_thread() else { continue };
            let body = outgoing_body(&o.author, &n.body);
            let matches: Vec<&RemoteThread> = s
                .threads
                .iter()
                .filter(|t| {
                    !taken.contains(&t.id)
                        && t.path == n.path
                        && t.comments
                            .first()
                            .is_some_and(|c| c.review_id == o.remote_id && c.body.trim() == body.trim())
                })
                .collect();
            let Some(t) = matches.iter().find(|t| t.line == Some(n.line)).or(matches.first()) else { continue };
            taken.insert(t.id.clone());
            s.aliases.insert(n.thread_id.clone(), t.id.clone());
            done.push(o.id.clone());
        }
        if !done.is_empty() {
            self.store.save_snapshot(&s)?;
        }
        done.iter().try_for_each(|id| self.store.delete_op(r, id))
    }

    pub async fn submit_review(&self, r: &PrRef, event: ReviewEvent, body: &str, reviewed_sha: &str) -> Result<()> {
        let _guard = self.lock(r).await;
        let snap = self.store.require_snapshot(r)?;
        let drafts: Vec<Op> =
            self.store.ops(r).into_iter().filter(|o| o.as_thread().is_some() && o.status == Status::Draft).collect();
        if reviewed_sha != snap.item.head_sha {
            bail!("There are new commits. Update the diff before submitting your review.");
        }
        let lost = drafts.iter().filter(|o| o.as_thread().is_some_and(|t| t.outdated)).count();
        if lost > 0 {
            bail!("{lost} draft(s) point to code that is gone. Discard them or comment again.");
        }
        if event != ReviewEvent::Approve && body.trim().is_empty() && drafts.is_empty() {
            bail!("An empty review can only be an approval");
        }
        let gh = self.gh(r)?;
        let inputs: Vec<_> = drafts.iter().filter_map(|o| Some(thread_input(o, o.as_thread()?))).collect();
        // Si falla, los drafts siguen siendo drafts: GitHub acepta o rechaza el review entero.
        let review = gh.submit_review(&snap.id, reviewed_sha, event, body, &inputs).await.map_err(|e| {
            let hint = if e.downcast_ref::<GitHubError>().is_some_and(|e| e.uncertain) {
                " It may have gone through: check on GitHub before sending it again."
            } else if snap.has_remote_pending_review {
                " You have a pending review on the GitHub website: submit or discard it there first."
            } else {
                ""
            };
            anyhow!("{e}{hint}")
        })?;
        self.adopt(r, &gh, &review, &drafts).await?;
        self.push(r).await?;
        let _ = self.pull(r).await; // el review ya salió; si esto falla, lo levanta el próximo sync
        Ok(())
    }

    pub async fn set_viewed(&self, r: &PrRef, path: &str, viewed: bool) -> Result<()> {
        let _guard = self.lock(r).await;
        let mut s = self.store.require_snapshot(r)?;
        self.gh(r)?.set_viewed(&s.id, path, viewed).await?;
        for f in s.files.iter_mut().filter(|f| f.path == path) {
            f.viewed = viewed;
        }
        self.store.save_snapshot(&s)
    }

    /// Reintenta algo que falló, o aprueba lo que propuso un agente.
    pub async fn retry(&self, r: &PrRef, op_id: &str) -> Result<()> {
        if let Some(o) =
            self.store.ops(r).into_iter().find(|o| o.id == op_id && matches!(o.status, Status::Failed | Status::Held))
        {
            self.store.save_op(r, &Op { status: Status::Queued, error: None, ..o })?;
        }
        self.flush(r).await
    }

    pub async fn content(&self, r: &PrRef, sha: &str, path: &str) -> Result<String> {
        if let Some(hit) = self.store.read_blob(&r.repo, sha, path) {
            return Ok(hit);
        }
        let text = match self.sources.checkout(&r.repo) {
            Some(local) if local.ensure(&r.repo, sha).await => local.content(sha, path).await?,
            _ => self.gh(r)?.content(&r.repo, sha, path).await?,
        };
        self.store.write_blob(&r.repo, sha, path, &text)?;
        Ok(text)
    }

    /// Archivos entre dos commits. Si hubo rebase o force-push, limitado a los archivos del PR.
    pub async fn range(&self, r: &PrRef, base: &str, head: &str) -> Result<Vec<ChangedFile>> {
        let snap = self.store.require_snapshot(r)?;
        let viewed: HashSet<&str> = snap.files.iter().filter(|f| f.viewed).map(|f| f.path.as_str()).collect();
        let mark = |mut f: ChangedFile| {
            f.viewed = viewed.contains(f.path.as_str());
            f
        };
        if let Some(local) = self.sources.checkout(&r.repo)
            && local.ensure(&r.repo, base).await
            && local.ensure(&r.repo, head).await
        {
            // Después de un rebase, el diff directo también trae lo que entró por la base: se queda con lo del PR.
            let linear = local.is_ancestor(base, head).await;
            let mine: HashSet<&str> = snap.files.iter().flat_map(|f| [f.path.as_str(), f.old_path.as_str()]).collect();
            return Ok(local
                .compare(base, head)
                .await?
                .into_iter()
                .filter(|f| linear || mine.contains(f.path.as_str()))
                .map(mark)
                .collect());
        }
        let gh = self.gh(r)?;
        let c = gh.compare(&r.repo, base, head).await?;
        if c.merge_base == base {
            return Ok(c.files.into_iter().map(mark).collect());
        }
        let (a, b) = try_join(gh.tree(&r.repo, base), gh.tree(&r.repo, head)).await?;
        Ok(snap
            .files
            .iter()
            .filter(|f| a.get(&f.path) != b.get(&f.path))
            .map(|f| ChangedFile {
                old_path: f.path.clone(),
                additions: 0,
                deletions: 0,
                status: if !a.contains_key(&f.path) {
                    FileStatus::Added
                } else if !b.contains_key(&f.path) {
                    FileStatus::Removed
                } else {
                    FileStatus::Modified
                },
                ..f.clone()
            })
            .collect())
    }

    /// Los commits del PR que tocaron un archivo, en orden.
    pub async fn history(&self, r: &PrRef, path: &str) -> Result<Vec<FileCommit>> {
        let snap = self.store.require_snapshot(r)?;
        let (base, head) = (&snap.merge_base_sha, &snap.item.head_sha);
        let mut found = vec![];
        if let Some(local) = self.sources.checkout(&r.repo)
            && local.ensure(&r.repo, base).await
            && local.ensure(&r.repo, head).await
        {
            found = local.history(base, head, path).await?;
        } else {
            let gh = self.gh(r)?;
            let old = snap.files.iter().find(|f| f.path == path).map_or(path, |f| &f.old_path);
            for name in [path, old] {
                for sha in gh.history(&r.repo, head, name).await? {
                    if !found.iter().any(|c: &FileCommit| c.sha == sha) {
                        found.push(FileCommit { sha, path: name.into() });
                    }
                }
                if old == path {
                    break;
                }
            }
        }
        Ok(snap.commits.iter().filter_map(|c| found.iter().find(|f| f.sha == c.sha).cloned()).collect())
    }

    /// Deja en disco el código que rodea a cada thread, para que el agente tenga contexto sin red.
    pub async fn cache_thread_files(&self, r: &PrRef) -> Result<()> {
        let Some(s) = self.store.snapshot(r) else { return Ok(()) };
        for t in self.store.threads(r).iter().filter(|t| !t.resolved && t.line.is_some()) {
            let (path, sha) = code_at(&s, t.side, &t.path);
            self.content(r, &sha, &path).await?;
        }
        Ok(())
    }
}

/// Path y commit que corresponden a cada lado del diff.
pub fn code_at(s: &Snapshot, side: Side, path: &str) -> (String, String) {
    match side {
        Side::Right => (path.into(), s.item.head_sha.clone()),
        Side::Left => (
            s.files.iter().find(|f| f.path == path).map_or_else(|| path.into(), |f| f.old_path.clone()),
            s.merge_base_sha.clone(),
        ),
    }
}
fn remote_thread(s: &Snapshot, id: &str) -> Option<String> {
    s.aliases
        .get(id)
        .cloned()
        .or_else(|| display_ids(s).into_iter().find(|(_, shown)| shown == id).map(|(remote, _)| remote.into()))
}
