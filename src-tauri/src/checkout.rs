//! El repo que la persona ya tiene clonado. Solo lectura: nunca cambia de branch,
//! ni toca el working tree, ni mueve refs. Lo único que agrega son objetos, vía fetch.
use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use futures::future::{join_all, try_join, try_join_all};
use serde::Serialize;
use tokio::process::Command;
use tokio::sync::OnceCell;

use crate::types::*;

const MAX_FILE: u64 = 64 * 1024 * 1024;

struct Output {
    code: i32,
    out: Vec<u8>,
    err: String,
}
async fn git_for(dir: &Path, args: &[&str], timeout: Duration) -> Result<Output> {
    let child = Command::new("git")
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output();
    let o = tokio::time::timeout(timeout, child)
        .await
        .with_context(|| format!("git {}: timed out", args[0]))?
        .context("Could not run git")?;
    Ok(Output {
        code: o.status.code().unwrap_or(-1),
        out: o.stdout,
        err: String::from_utf8_lossy(&o.stderr).into_owned(),
    })
}
async fn git(dir: &Path, args: &[&str]) -> Result<Output> {
    git_for(dir, args, Duration::from_secs(30)).await
}
async fn git_ok(dir: &Path, args: &[&str]) -> Result<String> {
    let o = git(dir, args).await?;
    if o.code != 0 {
        bail!("git {}: {}", args[0], o.err.trim().chars().take(300).collect::<String>());
    }
    Ok(String::from_utf8_lossy(&o.out).into_owned())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Remote {
    pub name: String,
    pub repo: RepoRef,
}
/// Salida de `git remote -v`. Un host sin puntos puede ser un alias de ~/.ssh/config.
pub fn parse_remotes(out: &str) -> Vec<Remote> {
    regex!(r"(?m)^(\S+)\t(\S+) \(fetch\)").captures_iter(out).filter_map(|l| {
        let url = regex!(r"^(?:(https?|ssh|git)://)?(?:[^@/]+@)?([\w.-]+)(?::(\d+)/|[:/])/?(?:.*/)?([\w.-]+)/([\w.-]+?)(?:\.git)?/?$").captures(l.get(2)?.as_str())?;
        // El puerto importa en https (es parte del host de GHES), no en ssh. ssh.github.com es github.com.
        let name = if &url[2] == "ssh.github.com" { DOTCOM } else { &url[2] };
        let web = url.get(1).is_some_and(|s| s.as_str().starts_with("http"));
        let host = match url.get(3).filter(|_| web) {
            Some(port) => format!("{name}:{}", port.as_str()),
            None => name.into(),
        };
        Some(Remote { name: l[1].into(), repo: RepoRef { host: normalize_host(&host), owner: url[4].into(), repo: url[5].into() } })
    }).collect()
}
fn is_alias(host: Option<&str>) -> bool {
    host.is_some_and(|h| !h.contains(['.', ':']))
}
pub fn match_remote<'a>(remotes: &'a [Remote], r: &RepoRef) -> Option<&'a Remote> {
    let same: Vec<_> = remotes
        .iter()
        .filter(|x| x.repo.owner.eq_ignore_ascii_case(&r.owner) && x.repo.repo.eq_ignore_ascii_case(&r.repo))
        .collect();
    let without_port = r.host.as_deref().and_then(|h| h.split(':').next());
    same.iter()
        .find(|x| x.repo.host == r.host)
        .or_else(|| same.iter().find(|x| is_alias(x.repo.host.as_deref()) || x.repo.host.as_deref() == without_port))
        .copied()
}

pub async fn remotes_of(dir: &Path) -> Vec<Remote> {
    let Ok(out) = git_ok(dir, &["remote", "-v"]).await else { return vec![] };
    join_all(parse_remotes(&out).into_iter().map(|mut x| async {
        if is_alias(x.repo.host.as_deref()) {
            let alias = x.repo.host.clone().unwrap_or_default();
            let ssh = Command::new("ssh").args(["-G", "--", &alias]).stdin(Stdio::null()).kill_on_drop(true).output();
            if let Ok(Ok(o)) = tokio::time::timeout(Duration::from_secs(5), ssh).await
                && let Some(m) = regex!(r"(?m)^hostname (\S+)$").captures(&String::from_utf8_lossy(&o.stdout))
            {
                x.repo.host = if &m[1] == "ssh.github.com" { None } else { normalize_host(&m[1]) };
            }
        }
        x
    }))
    .await
}

/// Busca repos en una carpeta (o ella misma), sin meterse adentro de cada repo.
pub async fn find_checkouts(root: &Path) -> BTreeMap<String, String> {
    let mut found = BTreeMap::new();
    let mut queue = vec![(root.to_path_buf(), 4)];
    while let Some((dir, left)) = queue.pop() {
        let dot_git = dir.join(".git");
        if dot_git.exists() {
            // `.git` como archivo es un worktree o submódulo; alcanza con el repo principal, salvo que lo hayan elegido a mano.
            if dot_git.is_dir() || dir == root {
                for r in remotes_of(&dir).await {
                    found.entry(r.repo.key().to_lowercase()).or_insert_with(|| dir.to_string_lossy().into_owned());
                }
            }
            continue;
        }
        if left == 0 {
            continue;
        }
        let mut subdirs: Vec<PathBuf> = std::fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter(|e| {
                let n = e.file_name();
                let n = n.to_string_lossy();
                !n.starts_with('.') && n != "node_modules" && n != "Library"
            })
            .map(|e| e.path())
            .collect();
        subdirs.sort_by(|a, b| b.cmp(a)); // se saca del final: queda en orden alfabético
        queue.extend(subdirs.into_iter().map(|d| (d, left - 1)));
    }
    found
}

/// `git diff -z --name-status` más `git diff -z --numstat`.
fn parse_changes(status: &str, numstat: &str) -> Vec<ChangedFile> {
    let mut counts = HashMap::new();
    let mut nums = numstat.split('\0').filter(|s| !s.is_empty());
    while let Some(line) = nums.next() {
        let mut cols = line.splitn(3, '\t');
        let (add, del, path) = (cols.next().unwrap_or(""), cols.next().unwrap_or(""), cols.next().unwrap_or(""));
        // En un rename el path viene vacío y siguen el viejo y el nuevo.
        let path = if path.is_empty() { nums.nth(1).unwrap_or("") } else { path };
        counts.insert(path, (add.parse().unwrap_or(0), del.parse().unwrap_or(0)));
    }
    let mut files = vec![];
    let mut parts = status.split('\0').filter(|s| !s.is_empty());
    while let (Some(kind), Some(old_path)) = (parts.next(), parts.next()) {
        let (status, path) = match kind.as_bytes()[0] {
            b'A' => (FileStatus::Added, old_path),
            b'D' => (FileStatus::Removed, old_path),
            b'R' => (FileStatus::Renamed, parts.next().unwrap_or(old_path)),
            b'C' => (FileStatus::Copied, parts.next().unwrap_or(old_path)),
            _ => (FileStatus::Modified, old_path),
        };
        let (additions, deletions) = counts.get(path).copied().unwrap_or((0, 0));
        files.push(ChangedFile {
            path: path.into(),
            old_path: old_path.into(),
            status,
            additions,
            deletions,
            patch: None,
            viewed: false,
            version: None,
        });
    }
    files
}
async fn diff(dir: &Path, revs: &[&str]) -> Result<Vec<ChangedFile>> {
    let args = |format| {
        [
            &["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules", "-M", "-z", format],
            revs,
            &["--"],
        ]
        .concat()
    };
    let (status, nums) = (args("--name-status"), args("--numstat"));
    let (status, nums) = try_join(git_ok(dir, &status), git_ok(dir, &nums)).await?;
    Ok(parse_changes(&status, &nums))
}

#[derive(Clone, Debug, Serialize)]
pub struct Worktree {
    pub dir: String,
    /// `None`: HEAD suelto.
    pub branch: Option<String>,
    pub head: String,
    pub main: bool,
    /// Archivos sin commitear, contando los nuevos.
    pub dirty: usize,
    pub message: String,
    pub date: String,
}
#[derive(Clone, Debug, Serialize)]
pub struct LocalChanges {
    pub dir: String,
    pub branch: Option<String>,
    pub base: String,
    pub files: Vec<ChangedFile>,
}

type Fetch = (Instant, Arc<OnceCell<bool>>);
pub struct Checkout {
    pub dir: PathBuf,
    fetches: Mutex<HashMap<String, Fetch>>,
}

impl Checkout {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into(), fetches: Mutex::default() }
    }

    async fn has(&self, sha: &str) -> bool {
        git(&self.dir, &["cat-file", "-e", &format!("{sha}^{{commit}}")]).await.is_ok_and(|o| o.code == 0)
    }

    /// true si el commit está, trayéndolo si hace falta. Un fallo se recuerda un minuto.
    pub async fn ensure(&self, r: &RepoRef, sha: &str) -> bool {
        // Solo un hash completo: así nada que venga de afuera se interpreta como opción de git.
        if !(40..=64).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return false;
        }
        if self.has(sha).await {
            return true;
        }
        let cell = {
            let mut all = self.fetches.lock().unwrap();
            all.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(60));
            all.entry(sha.into()).or_insert_with(|| (Instant::now(), Arc::default())).1.clone()
        };
        *cell
            .get_or_init(|| async {
                let remotes = remotes_of(&self.dir).await;
                let Some(remote) = match_remote(&remotes, r) else { return false };
                let args = [
                    "fetch",
                    "--quiet",
                    "--no-tags",
                    "--no-write-fetch-head",
                    "--no-auto-maintenance",
                    "--recurse-submodules=no",
                    "--end-of-options",
                    &remote.name,
                    sha,
                ];
                let _ = git_for(&self.dir, &args, Duration::from_secs(120)).await;
                self.has(sha).await
            })
            .await
    }

    pub async fn content(&self, sha: &str, path: &str) -> Result<String> {
        let o = git(&self.dir, &["cat-file", "blob", &format!("{sha}:{path}")]).await?;
        Ok(if o.code == 0 { String::from_utf8_lossy(&o.out).into_owned() } else { String::new() }) // no existe en ese commit
    }

    pub async fn is_ancestor(&self, a: &str, b: &str) -> bool {
        git(&self.dir, &["merge-base", "--is-ancestor", "--end-of-options", a, b]).await.is_ok_and(|o| o.code == 0)
    }

    pub async fn compare(&self, base: &str, head: &str) -> Result<Vec<ChangedFile>> {
        diff(&self.dir, &[base, head]).await
    }

    /// Los commits que tocaron un archivo, del último al primero, siguiendo los renames.
    pub async fn history(&self, base: &str, head: &str, path: &str) -> Result<Vec<FileCommit>> {
        let range = format!("{base}..{head}");
        let out =
            git_ok(&self.dir, &["log", "--follow", "-M", "-z", "--format=%x01%H", "--name-status", &range, "--", path])
                .await?;
        // \1 sha \0 estado \0 path \0 [path nuevo \0]
        Ok(out
            .split('\u{1}')
            .filter_map(|c| {
                let mut parts = c.split('\0').map(|p| p.trim_matches('\n')).filter(|p| !p.is_empty());
                let sha = parts.next()?.to_string();
                Some(FileCommit { sha, path: parts.next_back()?.into() })
            })
            .collect())
    }

    /// El diff como texto, para un agente.
    pub async fn patch(&self, base: &str, head: &str) -> Result<Vec<u8>> {
        let o = git(
            &self.dir,
            &["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules", "-M", base, head, "--"],
        )
        .await?;
        if o.code != 0 {
            bail!("git diff: {}", o.err.trim())
        }
        Ok(o.out)
    }
    /// Copia todos los archivos de un commit a otra carpeta. Usa un índice aparte para no tocar el del repo,
    /// y deja los symlinks como texto: uno malicioso podría apuntar a cualquier archivo de la máquina.
    pub async fn export(&self, sha: &str, to: &Path, index: &Path) -> Result<()> {
        for args in [
            &["read-tree", sha][..],
            &[
                "-c",
                "core.symlinks=false",
                "checkout-index",
                "--all",
                "--force",
                &format!("--prefix={}/", to.display()),
            ],
        ] {
            let run = Command::new("git")
                .args(args)
                .current_dir(&self.dir)
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .env("LC_ALL", "C")
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_INDEX_FILE", index)
                .env("GIT_LFS_SKIP_SMUDGE", "1")
                .output();
            let o = tokio::time::timeout(Duration::from_secs(120), run)
                .await
                .context("git checkout-index: timed out")??;
            if !o.status.success() {
                bail!("git: {}", String::from_utf8_lossy(&o.stderr).trim())
            }
        }
        Ok(())
    }

    /// Todos los worktrees del repo. El primero es el principal.
    pub async fn worktrees(&self) -> Result<Vec<Worktree>> {
        let out = git_ok(&self.dir, &["worktree", "list", "--porcelain", "-z"]).await?;
        let found = join_all(out.split("\0\0").enumerate().map(|(i, block)| async move {
            let lines: Vec<&str> = block.split('\0').collect();
            let value = |k: &str| lines.iter().find_map(|l| l.strip_prefix(k)?.strip_prefix(' '));
            let (dir, head) = (value("worktree")?, value("HEAD")?);
            if lines.iter().any(|l| *l == "bare" || l.starts_with("prunable")) {
                return None;
            }
            let (status, log) = try_join(
                git_ok(Path::new(dir), &["status", "--porcelain", "-z", "--no-renames"]),
                git_ok(Path::new(dir), &["log", "-1", "--format=%s%x00%cI"]),
            )
            .await
            .ok()?;
            let (message, date) = log.trim().split_once('\0').unwrap_or_default();
            Some(Worktree {
                dir: dir.into(),
                head: head.into(),
                branch: value("branch").map(|b| b.trim_start_matches("refs/heads/").into()),
                main: i == 0,
                dirty: status.matches('\0').count(),
                message: message.into(),
                date: date.into(),
            })
        }))
        .await;
        Ok(found.into_iter().flatten().collect())
    }

    /// Lo que tiene cada worktree relacionado con el PR y todavía no se pusheó: commits, cambios sin commitear y archivos nuevos.
    pub async fn local_changes(&self, r: &RepoRef, branch: &str, pr_head: &str) -> Result<Vec<LocalChanges>> {
        let worktrees = self.worktrees().await?;
        if !self.ensure(r, pr_head).await {
            return Ok(vec![]);
        }
        let mut out: Vec<_> = try_join_all(worktrees.iter().map(|w| async move {
            let related = w.branch.as_deref() == Some(branch) || self.is_ancestor(pr_head, &w.head).await;
            if related { self.changes_in(w, pr_head).await.map(Some) } else { Ok(None) }
        }))
        .await?
        .into_iter()
        .flatten()
        .collect();
        out.sort_by_key(|l| l.branch.as_deref() != Some(branch));
        Ok(out)
    }

    async fn changes_in(&self, wt: &Worktree, pr_head: &str) -> Result<LocalChanges> {
        let dir = Path::new(&wt.dir);
        // Si falta hacer pull, comparar contra el PR mostraría sus commits al revés.
        let base = if wt.head != pr_head && self.is_ancestor(&wt.head, pr_head).await { &wt.head } else { pr_head };
        let (mut files, untracked) =
            try_join(diff(dir, &[base]), git_ok(dir, &["ls-files", "--others", "--exclude-standard", "-z"])).await?;
        for path in untracked.split('\0').filter(|p| !p.is_empty() && !p.ends_with('/')) {
            let was = files.iter().position(|f| f.path == path);
            if was.is_some_and(|i| files[i].status != FileStatus::Removed) {
                continue;
            }
            let text = read_worktree(dir, path).unwrap_or_default();
            let status = if let Some(i) = was {
                files.remove(i);
                FileStatus::Modified
            } else {
                FileStatus::Added
            };
            files.push(ChangedFile {
                path: path.into(),
                old_path: path.into(),
                status,
                additions: text.lines().count() as u64,
                deletions: 0,
                patch: None,
                viewed: false,
                version: None,
            });
        }
        for f in &mut files {
            let meta = dir.join(&f.path).symlink_metadata();
            let stamp = meta.map(|m| {
                (m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos()), m.len())
            });
            f.version = Some(stamp.map_or_else(|_| "x".into(), |(t, len)| format!("{t}-{len}")));
        }
        Ok(LocalChanges { dir: wt.dir.clone(), branch: wt.branch.clone(), base: base.into(), files })
    }
}

/// Un archivo tal como está en el disco. No sigue links ni sale de la carpeta.
pub fn read_worktree(dir: &Path, path: &str) -> Result<String> {
    let rel = Path::new(path);
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        bail!("Invalid path");
    }
    let full = dir.join(rel);
    let Ok(meta) = full.symlink_metadata() else { return Ok(String::new()) };
    if meta.is_symlink() {
        return Ok(std::fs::read_link(full)?.to_string_lossy().into_owned()); // lo mismo que guarda git
    }
    if !meta.is_file() {
        return Ok(String::new());
    }
    if meta.len() > MAX_FILE {
        bail!("The file is too large");
    }
    Ok(String::from_utf8_lossy(&std::fs::read(full)?).into_owned())
}
