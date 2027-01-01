#![allow(dead_code)]
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use drafty_core::checkout::Checkout;
use drafty_core::github::GitHub;
use drafty_core::store::{Mode, Store, ThreadInput, random_id};
use drafty_core::sync::{Sources, Syncer};
use drafty_core::types::*;
use serde_json::{Value, json};

/// Carpeta temporal que se borra sola.
pub struct Tmp(pub PathBuf);
impl Tmp {
    pub fn new() -> Self {
        let p = std::env::temp_dir().canonicalize().unwrap().join(format!("drafty-{}", random_id::<6>()));
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
impl std::ops::Deref for Tmp {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

/// `test/fake-github.mjs` en otro proceso: valida cada query contra el schema oficial de GitHub.
pub struct Fake {
    child: Child,
    pub api: String,
    control: String,
}
impl Drop for Fake {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Fake {
    pub fn start(files: Value) -> Self {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../test/serve.mjs");
        let mut child = Command::new("node")
            .arg(script)
            .arg(files.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let v: Value = serde_json::from_str(&line).unwrap();
        Self { child, api: v["api"].as_str().unwrap().into(), control: v["control"].as_str().unwrap().into() }
    }
    /// Corre JavaScript sobre el servidor: `gh`, `db` y `files`.
    pub async fn js(&self, code: &str) -> Value {
        let res = reqwest::Client::new().post(&self.control).body(code.to_string()).send().await.unwrap();
        let (ok, text) = (res.status().is_success(), res.text().await.unwrap());
        assert!(ok, "{text}");
        serde_json::from_str(&text).unwrap()
    }
    pub async fn mutations(&self) -> Value {
        self.js("return db.log.filter(x => x !== 'query' && x !== 'rest')").await
    }
    pub async fn clear_log(&self) {
        self.js("db.log.length = 0; db.paths.length = 0").await;
    }
}

pub struct Test {
    pub host: Option<String>,
    pub api: String,
    pub checkout: Mutex<Option<Arc<Checkout>>>,
}
impl Sources for Test {
    fn github(&self, r: &RepoRef) -> Result<GitHub> {
        assert_eq!(r.host, self.host);
        let base = &self.api;
        match &self.host {
            None => GitHub::at("x", None, base.clone(), format!("{base}/graphql")),
            Some(h) => GitHub::at("x", Some(h), format!("{base}/api/v3"), format!("{base}/api/graphql")),
        }
    }
    fn checkout(&self, _: &RepoRef) -> Option<Arc<Checkout>> {
        self.checkout.lock().unwrap().clone()
    }
}

pub struct Setup {
    pub gh: Fake,
    pub root: Tmp,
    pub store: Store,
    pub syncer: Syncer<Test>,
    pub pr: PrRef,
}
pub fn pr() -> PrRef {
    PrRef::parse("acme/shop#7").unwrap()
}
pub fn me() -> Author {
    Author::user("tom")
}
pub fn files() -> Value {
    json!([{ "path": "src/a.ts", "before": "one\ntwo\nthree\n", "after": "one\nTWO\nthree\n", "patch": "@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three" }])
}
impl Setup {
    pub async fn new() -> Self {
        Self::with(files(), pr()).await
    }
    pub async fn with(files: Value, pr: PrRef) -> Self {
        let (gh, root) = (Fake::start(files), Tmp::new());
        let store = Store::new(root.0.clone());
        let syncer = Syncer::new(
            store.clone(),
            Test { host: pr.repo.host.clone(), api: gh.api.clone(), checkout: Mutex::default() },
        );
        syncer.sync(&pr).await.unwrap();
        gh.js("db.log.length = 0").await;
        Self { gh, root, store, syncer, pr }
    }
    /// La CLI de verdad, como la usa un agente.
    pub fn cli(&self, args: &[&str]) -> String {
        let o = Command::new(env!("CARGO_BIN_EXE_drafty"))
            .args(["--pr", &self.pr.key()])
            .args(args)
            .env("DRAFTY_HOME", &self.root.0)
            .env("DRAFTY_AGENT", "claude")
            .output()
            .unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8(o.stdout).unwrap()
    }
    pub fn cli_json(&self, args: &[&str]) -> Value {
        serde_json::from_str(&self.cli(&[args, &["--json"]].concat())).unwrap()
    }
    pub fn comment(&self, line: u32, body: &str, mode: Mode) -> String {
        self.store
            .add_thread(
                &self.pr,
                ThreadInput {
                    path: "src/a.ts".into(),
                    side: Side::Right,
                    line,
                    start_line: None,
                    body: body.into(),
                    mode,
                },
                &me(),
            )
            .unwrap()
    }
    pub fn thread(&self, id: &str) -> Thread {
        self.store.thread(&self.pr, id).unwrap()
    }
    pub async fn sync(&self) {
        self.syncer.sync(&self.pr).await.unwrap();
    }
}

pub fn git(cwd: &Path, args: &[&str]) -> String {
    let o = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8_lossy(&o.stdout).trim().into()
}
pub fn write(dir: &Path, path: &str, text: &str) {
    let p = dir.join(path);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}
pub fn commit(dir: &Path, files: &[(&str, &str)], message: &str) -> String {
    for (path, text) in files {
        write(dir, path, text);
    }
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", message]);
    git(dir, &["rev-parse", "HEAD"])
}
