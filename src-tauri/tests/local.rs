mod common;
use std::path::PathBuf;
use std::sync::Arc;

use common::*;
use drafty_core::agent::resolve_pr;
use drafty_core::checkout::{Checkout, find_checkouts, match_remote, parse_remotes, read_worktree};
use drafty_core::context;
use drafty_core::review::{Request, Workspace, run};
use drafty_core::store::{Mode, Store, ref_from_path};
use drafty_core::types::*;
use serde_json::json;

/// Un "GitHub" en disco, y un clon parado en feature que todavía no tiene el último push.
struct Repos {
    root: Tmp,
    clone: PathBuf,
    base: String,
    first: String,
    head: String,
}
fn repos() -> Repos {
    let root = Tmp::new();
    let (origin, clone) = (root.join("acme/shop"), root.join("code/shop"));
    std::fs::create_dir_all(&origin).unwrap();
    std::fs::create_dir_all(root.join("code")).unwrap();
    git(&origin, &["init", "-q", "-b", "main"]);
    git(&origin, &["config", "uploadpack.allowAnySHA1InWant", "true"]);
    let base = commit(
        &origin,
        &[
            ("a.ts", "one\ntwo\n"),
            ("old name.ts", "x1\nx2\nx3\nx4\n"),
            ("ñandú.ts", "a\n"),
            ("AGENTS.md", "reglas\n"),
            (".claude/settings.json", "{}"),
        ],
        "base",
    );
    git(&origin, &["checkout", "-qb", "feature"]);
    let first = commit(&origin, &[("a.ts", "one\nTWO\n")], "primero");
    // Un "ssh" que corre el comando acá mismo, configurado como quien usa otra clave para el trabajo.
    let ssh = root.join("ssh");
    std::fs::write(&ssh, "#!/bin/sh\nfor last; do :; done\neval \"$last\"\n").unwrap();
    std::fs::set_permissions(&ssh, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let ssh = ssh.to_str().unwrap();
    git(
        &root,
        &[
            "-c",
            &format!("core.sshCommand={ssh}"),
            "clone",
            "-q",
            "-b",
            "feature",
            &format!("ssh://git@github.com{}", origin.display()),
            clone.to_str().unwrap(),
        ],
    );
    git(&clone, &["config", "core.sshCommand", ssh]);
    let head = commit(&origin, &[("a.ts", "one\nTWO\nthree\n")], "segundo");
    Repos { root, clone, base, first, head }
}

#[test]
fn remotes_over_ssh_https_ports_aliases_and_on_prem() {
    let one = |u: &str| parse_remotes(&format!("origin\t{u} (fetch)\norigin\t{u} (push)\n")).remove(0);
    let repo = pr().repo;
    for u in [
        "git@github.com:acme/shop.git",
        "https://github.com/acme/shop",
        "https://tom:x@github.com/acme/shop.git",
        "ssh://git@ssh.github.com:443/acme/shop.git",
    ] {
        assert_eq!(one(u).repo, repo, "{u}");
    }
    for (u, host) in [
        ("git@ghe.corp.com:acme/shop.git", "ghe.corp.com"),
        ("ssh://git@ghe.corp.com:2222/acme/shop.git", "ghe.corp.com"),
        ("https://ghe.corp.com:8443/acme/shop.git", "ghe.corp.com:8443"),
    ] {
        assert_eq!(one(u).repo.host.as_deref(), Some(host), "{u}");
    }
    assert!(match_remote(&[one("git@trabajo:acme/shop.git")], &repo).is_some(), "alias de ssh");
    assert!(match_remote(&[one("git@ghe.corp.com:acme/shop.git")], &repo).is_none(), "mismo nombre en otro servidor");
}

#[tokio::test(flavor = "multi_thread")]
async fn github_enterprise_has_its_own_api_and_folder() {
    let ghe = PrRef::parse("ghe.corp.com:8443/acme/shop#7").unwrap();
    for r in [pr(), ghe.clone()] {
        let dir = Store::new("/r").pr_dir(&r).join("ops/x");
        assert_eq!(ref_from_path(dir.strip_prefix("/r/prs").unwrap()), Some((r, vec!["ops".into(), "x".into()])));
    }
    let t = Setup::with(files(), ghe.clone()).await;
    assert_eq!(t.gh.js("return db.paths.every(p => p.startsWith('/api/v3/'))").await, true);
    assert!(t.store.snapshot(&pr()).is_none());
    assert_eq!(t.store.list_prs()[0].item.pr, ghe);
    let id = t.comment(2, "hola", Mode::Now);
    t.cli(&["reply", &id, "listo"]);
    t.sync().await;
    assert_eq!(t.gh.js("return db.threads[0].list.length").await, 2);
}

#[tokio::test]
async fn finds_the_repos_in_a_folder() {
    let dir = Tmp::new();
    for (d, url) in [
        ("work/shop", "git@ghe.corp.com:Acme/Shop.git"),
        ("oss/lib", "https://github.com/o/lib"),
        ("node_modules/x", "https://github.com/no/no"),
    ] {
        let d = dir.join(d);
        std::fs::create_dir_all(&d).unwrap();
        git(&d, &["init", "-q"]);
        git(&d, &["remote", "add", "origin", url]);
    }
    let path = |d: &str| dir.join(d).to_str().unwrap().to_string();
    assert_eq!(
        find_checkouts(&dir).await.into_iter().collect::<Vec<_>>(),
        [("ghe.corp.com/acme/shop".to_string(), path("work/shop")), ("o/lib".to_string(), path("oss/lib"))]
    );
}

#[tokio::test]
async fn fetches_missing_commits_without_touching_branch_refs_or_files() {
    let (r, repo) = (repos(), pr().repo);
    write(&r.clone, "a.ts", "sin guardar\n");
    let state = || {
        [
            git(&r.clone, &["for-each-ref"]),
            git(&r.clone, &["status", "--porcelain"]),
            git(&r.clone, &["rev-parse", "HEAD"]),
        ]
    };
    let (before, c) = (state(), Checkout::new(&r.clone));
    assert_eq!(tokio::join!(c.ensure(&repo, &r.head), c.ensure(&repo, &r.head)), (true, true));
    assert_eq!(c.content(&r.head, "a.ts").await.unwrap(), "one\nTWO\nthree\n");
    assert_eq!(c.content(&r.head, "no-existe.ts").await.unwrap(), "");
    assert_eq!(c.content(&r.base, "ñandú.ts").await.unwrap(), "a\n");
    assert!(!c.ensure(&repo, &"9".repeat(40)).await && !c.ensure(&repo, "--upload-pack=x").await);
    assert_eq!(state(), before);
}

#[tokio::test]
async fn local_changes_behind_uncommitted_new_renamed_and_committed() {
    let (r, repo) = (repos(), pr().repo);
    let c = Checkout::new(&r.clone);
    let l = c.local_changes(&repo, "feature", &r.head).await.unwrap().remove(0);
    assert_eq!((l.base, l.files.len()), (r.first, 0), "falta el pull: no se muestran los commits del PR al revés");
    git(&r.clone, &["pull", "-q"]);
    git(&r.clone, &["mv", "old name.ts", "new name.ts"]);
    write(&r.clone, "a.ts", "one\nTWO\n3\n");
    write(&r.clone, "nuevo.ts", "x\ny\n");
    std::fs::remove_file(r.clone.join("ñandú.ts")).unwrap();
    let l = c.local_changes(&repo, "feature", &r.head).await.unwrap().remove(0);
    assert_eq!(l.base, r.head);
    let got: Vec<_> =
        l.files.iter().map(|f| (f.status, f.old_path.as_str(), f.path.as_str(), f.additions, f.deletions)).collect();
    assert_eq!(
        got,
        [
            (FileStatus::Modified, "a.ts", "a.ts", 1, 1),
            (FileStatus::Renamed, "old name.ts", "new name.ts", 0, 0),
            (FileStatus::Removed, "ñandú.ts", "ñandú.ts", 0, 1),
            (FileStatus::Added, "nuevo.ts", "nuevo.ts", 2, 0),
        ]
    );
    commit(&r.clone, &[], "fix");
    assert_eq!(
        c.local_changes(&repo, "feature", &r.head).await.unwrap()[0].files.len(),
        4,
        "un commit sin pushear también cuenta"
    );
    std::os::unix::fs::symlink("/etc/hostname", r.clone.join("link")).unwrap();
    assert_eq!(read_worktree(&r.clone, "link").unwrap(), "/etc/hostname");
    assert!(read_worktree(&r.clone, "../ssh").is_err());
}

#[tokio::test]
async fn lists_worktrees_and_relates_the_agents_one() {
    let (r, repo) = (repos(), pr().repo);
    let c = Checkout::new(&r.clone);
    git(&r.clone, &["pull", "-q"]);
    let (agent, other) = (r.root.join("code/agente"), r.root.join("code/otro"));
    git(&r.clone, &["worktree", "add", "-q", "-b", "claude/fix", agent.to_str().unwrap()]);
    git(&r.clone, &["worktree", "add", "-q", "--detach", other.to_str().unwrap(), "origin/main"]);
    write(&agent, "a.ts", "arreglado\n");
    write(&agent, "b.ts", "");
    let list = c.worktrees().await.unwrap();
    let got: Vec<_> = list.iter().map(|w| (PathBuf::from(&w.dir), w.branch.as_deref(), w.main, w.dirty)).collect();
    assert_eq!(
        got,
        [
            (r.clone.clone(), Some("feature"), true, 0),
            (agent.clone(), Some("claude/fix"), false, 2),
            (other.clone(), None, false, 0)
        ]
    );
    assert_eq!(list[0].message, "segundo");
    let local: Vec<_> = c
        .local_changes(&repo, "feature", &r.head)
        .await
        .unwrap()
        .iter()
        .map(|l| (PathBuf::from(&l.dir), l.files.len()))
        .collect();
    assert_eq!(local, [(r.clone.clone(), 0), (agent.clone(), 2)]);
    let home = Tmp::new();
    let store = Store::new(home.0.clone());
    let item = PrListItem {
        pr: pr(),
        head_ref: "feature".into(),
        head_sha: r.head.clone(),
        state: "OPEN".into(),
        ..Default::default()
    };
    store.save_snapshot(&Snapshot { item, ..Default::default() }).unwrap();
    assert_eq!(resolve_pr(&store, &r.clone, None).unwrap(), pr());
    assert_eq!(resolve_pr(&store, &agent, None).unwrap(), pr());
    assert!(resolve_pr(&store, &other, None).unwrap_err().to_string().contains("No PR"));
    std::fs::remove_dir_all(other).unwrap();
    assert_eq!(c.worktrees().await.unwrap().len(), 2, "uno borrado a mano no aparece");
}

fn api_files() -> serde_json::Value {
    json!([{ "path": "a.ts", "before": "API", "after": "API", "patch": "@@ -1,2 +1,3 @@" }])
}
/// Un PR sincronizado cuyo código está en el clon local.
async fn linked() -> (Setup, Repos) {
    let (t, r) = (Setup::with(api_files(), pr()).await, repos());
    t.gh.js(&format!("db.base = '{}'; db.head = '{}'", r.base, r.head)).await;
    *t.syncer.sources.checkout.lock().unwrap() = Some(Arc::new(Checkout::new(&r.clone)));
    t.sync().await;
    t.gh.clear_log().await;
    (t, r)
}

#[tokio::test(flavor = "multi_thread")]
async fn with_a_linked_repo_code_comes_from_disk() {
    let (t, r) = linked().await;
    assert_eq!(t.syncer.content(&t.pr, &r.head, "a.ts").await.unwrap(), "one\nTWO\nthree\n");
    let range = t.syncer.range(&t.pr, &r.first, &r.head).await.unwrap();
    assert_eq!(range.iter().map(|f| (f.path.as_str(), f.additions)).collect::<Vec<_>>(), [("a.ts", 1)]);
    assert_eq!(t.gh.js("return db.paths").await, json!([]));
    let empty = Tmp::new(); // vinculado a algo que no sirve: cae al API
    *t.syncer.sources.checkout.lock().unwrap() = Some(Arc::new(Checkout::new(empty.0.clone())));
    assert_eq!(t.syncer.content(&t.pr, &r.base, "a.ts").await.unwrap(), "API");
}

#[tokio::test(flavor = "multi_thread")]
async fn follows_a_file_through_commits_and_renames() {
    let (t, r) = linked().await;
    git(&r.clone, &["mv", "old name.ts", "ñ nuevo.ts"]);
    let moved = commit(&r.clone, &[("a.ts", "one\n")], "muda");
    let last = commit(&r.clone, &[("ñ nuevo.ts", "x1\nx2\nx3\nX4\n")], "cambia");
    let mut snap = t.store.snapshot(&t.pr).unwrap();
    snap.item.head_sha = last.clone();
    let add = |sha: &str| Commit { sha: sha.into(), ..snap.commits[0].clone() };
    snap.commits = [&r.first, &moved, &last].map(|s| add(s)).to_vec();
    t.store.save_snapshot(&snap).unwrap();
    let see = async |path: &str| -> Vec<(String, String)> {
        t.syncer.history(&t.pr, path).await.unwrap().into_iter().map(|c| (c.sha, c.path)).collect()
    };
    let at = |sha: &str, path: &str| (sha.to_string(), path.to_string());
    assert_eq!(see("ñ nuevo.ts").await, [at(&moved, "ñ nuevo.ts"), at(&last, "ñ nuevo.ts")]);
    assert_eq!(see("a.ts").await, [at(&r.first, "a.ts"), at(&moved, "a.ts")]);
    assert_eq!(see("no.ts").await, []);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_draws_the_architecture_of_each_commit() {
    let (t, r) = linked().await;
    let (script, seen) = (t.root.join("agente.sh"), t.root.join("seen"));
    let answer = json!({ "summary": "Suma B", "before": "flowchart LR\n  A", "steps": [
        { "commit": &r.head[..10], "summary": "aparece B", "diagram": "```mermaid\nflowchart LR\n  A --> B\n```" },
        { "commit": "0123456789", "diagram": "flowchart LR\n  X" },
    ]});
    std::fs::write(
        &script,
        format!("cat > {0}.prompt; cat .drafty/commits/* > {0}.files\ncat <<'FIN'\n{answer}\nFIN\n", seen.display()),
    )
    .unwrap();
    t.store
        .save_settings(json!({ "reviewers": [{ "name": "mio", "command": format!("sh {}", script.display()) }] }))
        .unwrap();
    let mut snap = t.store.snapshot(&t.pr).unwrap();
    let add =
        |sha: &str, parent: &str| Commit { sha: sha.into(), parent: Some(parent.into()), ..snap.commits[0].clone() };
    snap.commits = vec![add(&r.first, &r.base), add(&r.head, &r.first)];
    let checkout = Checkout::new(&r.clone);
    let ws = Workspace::prepare(&t.store, &snap, &checkout, &[]).await.unwrap();
    ws.add_commits(&snap, &checkout).await.unwrap();
    let req = Request { architecture: true, ..Default::default() };
    let out = run(&t.store, &snap, &ws, "custom:mio", &req).await.unwrap();
    assert_eq!((out.summary.as_str(), out.skipped), ("Suma B", 1));
    let read = |x: &str| std::fs::read_to_string(format!("{}.{x}", seen.display())).unwrap();
    assert!(read("prompt").contains(&r.first) && read("files").contains("+TWO") && read("files").contains("+three"));
    let drawn = t.store.architecture(&t.pr).unwrap();
    assert_eq!((drawn.before.as_str(), drawn.head.as_str()), ("flowchart LR\n  A", r.head.as_str()));
    let steps: Vec<_> = drawn.steps.iter().map(|s| (s.sha.as_str(), s.diagram.as_str())).collect();
    assert_eq!(steps, [(r.head.as_str(), "flowchart LR\n  A --> B")]);
    assert!(t.store.threads(&t.pr).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn agents_review_a_copy_with_context_and_only_propose() {
    let (t, r) = linked().await;
    write(&r.clone, "docs/spec.md", "máximo 3 reintentos\n");
    // Un agente que deja constancia de lo que vio, ensucia su copia y contesta con texto de más.
    let script = t.root.join("agente.sh");
    let seen = t.root.join("seen");
    std::fs::write(&script, format!(r#"
cat > {seen}.prompt; ls -a > {seen}.ls; cat .drafty/changes.diff .drafty/context/* AGENTS.md > {seen}.files
echo roto > a.ts
echo 'Mirando...'
echo '{{"summary":"Casi","comments":[{{"file":"a.ts","line":2,"body":"falta un caso"}},{{"file":"a.ts","line":99,"body":"lejos"}},{{"file":"no.ts","line":1,"body":"x"}}]}}'
"#, seen = seen.display())).unwrap();
    t.store.save_settings(json!({
        "reviewers": [{ "name": "mio", "command": format!("sh {}", script.display()) }, { "name": "roto", "command": "echo no hay sesion >&2; exit 3" }],
        "context": { "acme/shop": ["docs/spec.md", "/no/existe.md"] },
    })).unwrap();
    let docs = context::refresh(&t.store, &t.pr.repo, |_| None, Some(&r.clone)).await.unwrap();
    assert!(docs[0].error.is_none() && docs[1].error.as_ref().unwrap().contains("Not found"));
    assert_eq!(context::cached(&t.store, &t.pr.repo), docs);

    let (snap, before) = (t.store.snapshot(&t.pr).unwrap(), git(&r.clone, &["status", "--porcelain"]));
    let ws = Workspace::prepare(&t.store, &snap, &Checkout::new(&r.clone), &docs).await.unwrap();
    let ask = |agent: &str| {
        (
            agent.to_string(),
            Request { focus: vec!["bugs".into()], notes: "mirá los reintentos".into(), ..Default::default() },
        )
    };
    let ((mio, req), (roto, _)) = (ask("custom:mio"), ask("custom:roto"));
    let (ok, failed) = tokio::join!(run(&t.store, &snap, &ws, &mio, &req), run(&t.store, &snap, &ws, &roto, &req));
    let ok = ok.unwrap();
    assert_eq!((ok.summary.as_str(), ok.comments, ok.skipped), ("Casi", 2, 1));
    let e = failed.unwrap_err().to_string();
    assert!(e.contains("It failed") && e.contains("no hay sesion"), "{e}");

    let read = |x: &str| std::fs::read_to_string(format!("{}.{x}", seen.display())).unwrap();
    assert!(read("prompt").contains("mirá los reintentos") && read("prompt").contains("Correctness"));
    assert!(
        read("files").contains("+three")
            && read("files").contains("máximo 3 reintentos")
            && read("files").contains("reglas")
    );
    assert!(!read("ls").contains(".claude"), "la configuración de agentes del repo no se ejecuta");
    let threads: Vec<_> =
        t.store.threads(&t.pr).iter().map(|x| (x.line, x.visibility, x.comments[0].author.clone())).collect();
    assert_eq!(
        threads,
        [(Some(2), Visibility::Proposed, Author::agent("mio")), (Some(99), Visibility::Local, Author::agent("mio"))]
    );
    assert_eq!(run(&t.store, &snap, &ws, &mio, &req).await.unwrap().comments, 0, "pedirlo de nuevo no duplica");
    assert_eq!(git(&r.clone, &["status", "--porcelain"]), before, "el repo de la persona no se toca");
    drop(ws);
    assert_eq!(std::fs::read_dir(t.store.root.join("reviews")).unwrap().count(), 0);
    assert_eq!(t.gh.mutations().await, json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_a_review_kills_everything_it_started() {
    let (t, r) = linked().await;
    let pid = t.root.join("pid");
    t.store.save_settings(json!({ "reviewers": [{ "name": "lento", "command": format!("sleep 300 & echo $! > {}; wait", pid.display()) }] })).unwrap();
    let snap = t.store.snapshot(&t.pr).unwrap();
    let ws = Workspace::prepare(&t.store, &snap, &Checkout::new(&r.clone), &[]).await.unwrap();
    let store = t.store.clone();
    let task = tokio::spawn(async move { run(&store, &snap, &ws, "custom:lento", &Request::default()).await });
    while std::fs::read_to_string(&pid).unwrap_or_default().trim().is_empty() {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    task.abort();
    let _ = task.await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let pid = std::fs::read_to_string(&pid).unwrap();
    let out = std::process::Command::new("ps").args(["-o", "stat=", "-p", pid.trim()]).output().unwrap();
    let stat = String::from_utf8_lossy(&out.stdout);
    assert!(stat.trim().is_empty() || stat.starts_with('Z'), "sigue vivo: {stat}");
}
