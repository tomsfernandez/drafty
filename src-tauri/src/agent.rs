//! Lo que ven los agentes, por la CLI o por MCP.
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::checkout::{match_remote, parse_remotes};
use crate::patch::can_publish_at;
use crate::store::{Mode, Store, ThreadInput};
use crate::sync::code_at;
use crate::types::*;

fn git(cwd: &Path, args: &[&str]) -> String {
    Command::new("git")
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim_end().to_string())
        .unwrap_or_default()
}

/// Qué PR mira el agente: el que diga, o el del branch en el que está parado. Solo lee git local.
pub fn resolve_pr(store: &Store, cwd: &Path, explicit: Option<&str>) -> Result<PrRef> {
    if let Some(text) = explicit {
        let r = PrRef::parse(text).with_context(|| {
            format!("Invalid PR: \"{text}\". Use owner/repo#123, or host/owner/repo#123 on GitHub Enterprise")
        })?;
        store.snapshot(&r).with_context(|| format!("{} is not in Drafty. Open it once in the app.", r.key()))?;
        return Ok(r);
    }
    let remotes = parse_remotes(&git(cwd, &["remote", "-v"]));
    let branch = git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let (in_repo, other): (Vec<_>, Vec<_>) =
        store.list_prs().into_iter().map(|s| s.item).partition(|p| match_remote(&remotes, &p.pr.repo).is_some());
    let is_open = |p: &&PrListItem| p.state == "OPEN";
    let mut same_branch = in_repo.iter().filter(|p| p.head_ref == branch);
    let best = same_branch
        .clone()
        .find(is_open)
        .or_else(|| same_branch.next())
        // Un agente suele trabajar en un worktree con su propio branch, salido del PR.
        .or_else(|| {
            in_repo
                .iter()
                .filter(is_open)
                .find(|p| !p.head_sha.is_empty() && git(cwd, &["merge-base", &p.head_sha, "HEAD"]) == p.head_sha)
        });
    if let Some(p) = best {
        return Ok(p.pr.clone());
    }
    let shown = if in_repo.is_empty() { other } else { in_repo };
    let list: Vec<_> = shown.iter().take(10).map(|p| format!("  {}  {}", p.pr.key(), p.title)).collect();
    bail!(
        "No PR opened in Drafty matches the branch \"{}\". Pick one:\n{}",
        if branch.is_empty() { "(no git)" } else { &branch },
        if list.is_empty() { "  (no PRs synced yet)".into() } else { list.join("\n") }
    )
}

#[derive(Serialize)]
pub struct AgentThread {
    pub thread: String,
    pub file: String,
    pub line: Option<u32>,
    pub start_line: Option<u32>,
    pub side: &'static str,
    pub resolved: bool,
    pub outdated: bool,
    pub awaiting_reply: bool,
    pub visibility: Visibility,
    pub code: Option<String>,
    pub comments: Vec<AgentComment>,
}
#[derive(Serialize)]
pub struct AgentComment {
    pub from: String,
    /// reviewer: la persona que usa la app. third_party: otra gente en GitHub.
    pub role: &'static str,
    pub body: String,
    pub at: String,
}
#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Filter {
    #[default]
    Pending,
    Open,
    All,
}

fn describe(store: &Store, s: &Snapshot, t: Thread) -> AgentThread {
    let code = t.line.and_then(|last| {
        let (path, sha) = code_at(s, t.side, &t.path);
        let text = store.read_blob(&s.item.pr.repo, &sha, &path).filter(|t| !t.is_empty())?;
        let (first, last) = (t.start_line.unwrap_or(last) as usize, last as usize);
        let lines = text
            .split('\n')
            .enumerate()
            .map(|(i, l)| (i + 1, l))
            .filter(|(n, _)| (first.saturating_sub(4)..=last + 4).contains(n));
        Some(
            lines
                .map(|(n, l)| format!("{} {n} | {l}", if (first..=last).contains(&n) { '>' } else { ' ' }))
                .collect::<Vec<_>>()
                .join("\n"),
        )
    });
    AgentThread {
        thread: t.id,
        file: t.path,
        line: t.line,
        start_line: t.start_line,
        side: if t.side == Side::Left { "old" } else { "new" },
        resolved: t.resolved,
        outdated: t.outdated,
        awaiting_reply: t.awaits_agent,
        visibility: t.visibility,
        code,
        comments: t
            .comments
            .into_iter()
            .map(|c| AgentComment {
                role: if c.author.is_agent() {
                    "agent"
                } else if c.mine {
                    "reviewer"
                } else {
                    "third_party"
                },
                from: c.author.name,
                body: c.body,
                at: c.created_at,
            })
            .collect(),
    }
}

pub fn list_threads(store: &Store, r: &PrRef, filter: Filter) -> Vec<AgentThread> {
    let Some(s) = store.snapshot(r) else { return vec![] };
    store
        .threads(r)
        .into_iter()
        .filter(|t| match filter {
            Filter::All => true,
            Filter::Open => !t.resolved,
            Filter::Pending => t.awaits_agent,
        })
        .map(|t| describe(store, &s, t))
        .collect()
}

/// Bloquea hasta que haya algo para responder, se cancele o pase el timeout.
pub fn wait_for_pending(store: &Store, r: &PrRef, timeout: Duration, cancelled: &AtomicBool) -> Vec<AgentThread> {
    let start = Instant::now();
    loop {
        let pending = list_threads(store, r, Filter::Pending);
        if !pending.is_empty() || start.elapsed() >= timeout || cancelled.load(Ordering::Relaxed) {
            return pending;
        }
        std::thread::sleep(Duration::from_millis(700).min(timeout.saturating_sub(start.elapsed())));
    }
}

/// Un comentario nuevo del agente: espera a que la persona lo acepte. Fuera del diff GitHub no acepta comentarios, así que ahí queda local.
pub fn propose_comment(
    store: &Store,
    r: &PrRef,
    path: &str,
    line: u32,
    start_line: Option<u32>,
    body: &str,
    author: &Author,
) -> Result<String> {
    let snap = store.require_snapshot(r)?;
    propose_at(store, r, &snap, path, line, start_line, body, author)
}
#[allow(clippy::too_many_arguments)]
pub fn propose_at(
    store: &Store,
    r: &PrRef,
    snap: &Snapshot,
    path: &str,
    line: u32,
    start_line: Option<u32>,
    body: &str,
    author: &Author,
) -> Result<String> {
    let Some(f) = snap.files.iter().find(|f| f.path == path) else { bail!("{path} is not changed in this PR") };
    let mode = if can_publish_at(f, Side::Right, line, start_line) { Mode::Draft } else { Mode::Local };
    store.add_thread_at(
        r,
        ThreadInput { path: path.into(), side: Side::Right, line, start_line, body: body.into(), mode },
        author,
        snap,
    )
}
