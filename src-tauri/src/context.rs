//! Documentos del proyecto que la persona linkea para que los agentes los tengan en cuenta.
//! La app los baja a `<root>/context/<repo>/`, y los agentes leen esa copia: no salen a la red.
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures::future::join_all;
use reqwest::header::CONTENT_TYPE;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

use crate::github::GitHub;
use crate::store::{Store, make_private_dir, read_json, repo_dir, write_atomic, write_json};
use crate::types::*;

const MAX_BYTES: usize = 5 * 1024 * 1024;
const MAX_FILES: usize = 200;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Document {
    /// Lo que escribió la persona: un link, un archivo o una carpeta.
    pub source: String,
    /// La copia local. `None` si nunca se pudo traer.
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn dir(store: &Store, r: &RepoRef) -> PathBuf {
    repo_dir(
        store.root.join("context"),
        &RepoRef { host: r.host.clone(), owner: r.owner.to_lowercase(), repo: r.repo.to_lowercase() },
    )
}
pub fn sources(store: &Store, r: &RepoRef) -> Vec<String> {
    store.settings().context.remove(&r.key().to_lowercase()).unwrap_or_default()
}
/// Lo que hay en disco, sin refrescar.
pub fn cached(store: &Store, r: &RepoRef) -> Vec<Document> {
    let known: Vec<Document> = read_json(&dir(store, r).join("index.json")).unwrap_or_default();
    sources(store, r)
        .into_iter()
        .map(|source| {
            known.iter().find(|d| d.source == source).cloned().unwrap_or(Document { source, path: None, error: None })
        })
        .collect()
}

/// `~/x`, `/x`, o algo relativo al repo local.
pub fn local_path(source: &str, checkout: Option<&Path>) -> Option<PathBuf> {
    if source.contains("://") {
        return None;
    }
    if let Some(rest) = source.strip_prefix("~/") {
        return Some(std::env::home_dir()?.join(rest));
    }
    let p = Path::new(source);
    if p.is_absolute() { Some(p.into()) } else { Some(checkout?.join(p)) }
}

/// Trae todo de nuevo. Lo que falla conserva la copia anterior, con el error anotado.
pub async fn refresh(
    store: &Store,
    r: &RepoRef,
    github: impl Fn(&RepoRef) -> Option<GitHub>,
    checkout: Option<&Path>,
) -> Result<Vec<Document>> {
    let (root, before) = (dir(store, r), cached(store, r));
    let http = reqwest::Client::builder().user_agent("drafty").timeout(Duration::from_secs(20)).build()?;
    let docs = join_all(before.into_iter().map(|old| async {
        let result = match local_path(&old.source, checkout) {
            Some(path) => copy_local(&path, &root, &old.source),
            None if old.source.contains("://") => download(&http, &old.source, &root, &github).await,
            None => Err(anyhow::anyhow!("Use a link, an absolute path, or link the repo folder to use relative paths")),
        };
        match result {
            Ok(path) => Document { path: Some(path.to_string_lossy().into_owned()), error: None, source: old.source },
            Err(e) => Document { error: Some(format!("{e:#}")), ..old },
        }
    }))
    .await;
    write_json(&root.join("index.json"), &docs)?;
    Ok(docs)
}

/// Nombre legible, y único por origen.
fn file_name(source: &str, ext: &str) -> String {
    let hash: String = Sha1::digest(source.as_bytes()).iter().take(3).map(|b| format!("{b:02x}")).collect();
    let tail =
        source.split(['?', '#']).next().unwrap_or(source).trim_end_matches('/').rsplit('/').next().unwrap_or("doc");
    let stem: String = regex!(r"[^\w.-]+")
        .replace_all(Path::new(tail).file_stem().and_then(|s| s.to_str()).unwrap_or("doc"), "-")
        .chars()
        .take(60)
        .collect();
    if ext.is_empty() { format!("{stem}-{hash}") } else { format!("{stem}-{hash}.{ext}") }
}
fn extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| e.len() <= 8 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or("")
        .to_lowercase()
}

fn copy_local(from: &Path, root: &Path, source: &str) -> Result<PathBuf> {
    let meta = from.metadata().with_context(|| format!("Not found: {}", from.display()))?;
    if meta.is_file() {
        if meta.len() > MAX_BYTES as u64 {
            bail!("The file is over 5 MB")
        }
        let to = root.join(file_name(source, &extension(&from.to_string_lossy())));
        write_atomic(&to, &std::fs::read(from)?)?;
        return Ok(to);
    }
    let to = root.join(file_name(source, ""));
    let tmp = root.join(format!("{}.new", file_name(source, "")));
    let _ = std::fs::remove_dir_all(&tmp);
    make_private_dir(&tmp)?;
    copy_docs(from, &tmp)?;
    let _ = std::fs::remove_dir_all(&to);
    std::fs::rename(&tmp, &to)?;
    Ok(to)
}
/// Solo documentos de texto: una carpeta puede ser un repo entero.
fn copy_docs(from: &Path, to: &Path) -> Result<()> {
    let (mut queue, mut files, mut bytes) = (vec![PathBuf::new()], 0, 0);
    while let Some(rel) = queue.pop() {
        for e in std::fs::read_dir(from.join(&rel))?.flatten() {
            let (name, kind) = (e.file_name(), e.file_type()?);
            let (text, path) = (name.to_string_lossy(), rel.join(&name));
            if text.starts_with('.') || text == "node_modules" {
                continue;
            }
            if kind.is_dir() {
                queue.push(path);
            } else if kind.is_file()
                && ["md", "mdx", "txt", "rst", "adoc", "html", "json", "yaml", "yml", "toml"]
                    .contains(&extension(&text).as_str())
            {
                (files, bytes) = (files + 1, bytes + e.metadata()?.len() as usize);
                if files > MAX_FILES || bytes > MAX_BYTES {
                    bail!("The folder has over {MAX_FILES} docs or 5 MB: pick a smaller one")
                }
                write_atomic(&to.join(&path), &std::fs::read(e.path())?)?;
            }
        }
    }
    if files == 0 {
        bail!("No text documents in that folder")
    }
    Ok(())
}

async fn download(
    http: &reqwest::Client,
    source: &str,
    root: &Path,
    github: &impl Fn(&RepoRef) -> Option<GitHub>,
) -> Result<PathBuf> {
    // Lo que está en GitHub se baja con la cuenta de la persona: así andan los repos privados.
    if let Some(m) =
        regex!(r"^https?://([^/]+)/([\w.-]+)/([\w.-]+)/(blob/([^/]+)/([^?#]+)|(?:issues|pull)/(\d+))").captures(source)
    {
        let repo = RepoRef { host: normalize_host(&m[1]), owner: m[2].into(), repo: m[3].into() };
        if let Some(gh) = github(&repo) {
            let (text, name) = match (m.get(6), m.get(7)) {
                (Some(path), _) => {
                    (gh.content(&repo, &m[5], &percent_decode(path.as_str())).await?, path.as_str().to_string())
                }
                (_, n) => (gh.issue(&repo, n.map_or("", |n| n.as_str())).await?, "issue.md".into()),
            };
            if text.is_empty() {
                bail!("Not found on GitHub, or the file is empty")
            }
            return save(root, source, &extension(&name), text.as_bytes());
        }
    }
    let url = reqwest::Url::parse(source).context("Invalid link")?;
    if !matches!(url.scheme(), "http" | "https") {
        bail!("Only http and https links")
    }
    let mut res = http.get(url.clone()).send().await.map_err(|e| e.without_url()).context("Could not open the link")?;
    if matches!(res.status().as_u16(), 401 | 403)
        || (res.url().path() != url.path()
            && regex!(r"(?i)log-?in|sign-?in|sso|oauth|saml").is_match(res.url().as_str()))
    {
        bail!("This page needs you to sign in. Export it and link the file instead.")
    }
    if !res.status().is_success() {
        bail!("The site answered {}", res.status())
    }
    let kind = res.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default().to_lowercase();
    let mut body = vec![];
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url())? {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_BYTES {
            bail!("The page is over 5 MB")
        }
    }
    if !kind.contains("html") {
        let ext = if kind.contains("pdf") { "pdf".into() } else { extension(url.path()) };
        return save(root, source, if ext.is_empty() { "txt" } else { &ext }, &body);
    }
    let converter = htmd::HtmlToMarkdown::builder()
        .skip_tags(vec!["script", "style", "noscript", "svg", "nav", "footer", "iframe"])
        .build();
    let text = converter.convert(&String::from_utf8_lossy(&body)).context("Could not read the page")?;
    // Una app que se dibuja con JavaScript llega vacía: mejor decirlo que darle nada al agente.
    if text.split_whitespace().count() < 20 {
        bail!("The page has no readable text (it may need JavaScript or a login). Export it and link the file instead.")
    }
    save(root, source, "md", format!("Source: {source}\n\n{text}").as_bytes())
}
fn save(root: &Path, source: &str, ext: &str, body: &[u8]) -> Result<PathBuf> {
    let to = root.join(file_name(source, ext));
    write_atomic(&to, body)?;
    Ok(to)
}
fn percent_decode(s: &str) -> String {
    let (b, mut out, mut i) = (s.as_bytes(), vec![], 0);
    while i < b.len() {
        match (b[i], s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())) {
            (b'%', Some(x)) => {
                out.push(x);
                i += 3
            }
            (x, _) => {
                out.push(x);
                i += 1
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
