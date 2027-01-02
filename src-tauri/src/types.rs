//! Los mismos tipos que `src/shared/types.ts`: viajan a la UI y se guardan en disco tal cual.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const DOTCOM: &str = "github.com";

macro_rules! regex {
    ($re:literal) => {{
        static RE: std::sync::LazyLock<::regex::Regex> = std::sync::LazyLock::new(|| ::regex::Regex::new($re).unwrap());
        &*RE
    }};
}
pub(crate) use regex;

fn is_false(b: &bool) -> bool {
    !b
}

/// `host` solo va en GitHub Enterprise Server; sin host es github.com.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RepoRef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    pub owner: String,
    pub repo: String,
}
impl RepoRef {
    /// `[host/]owner/repo`
    pub fn key(&self) -> String {
        match &self.host {
            Some(h) => format!("{h}/{}/{}", self.owner, self.repo),
            None => format!("{}/{}", self.owner, self.repo),
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        let m = regex!(r"^(?:https?://)?(?:([\w.-]+(?::\d+)?)/)?([\w.-]+)/([\w.-]+)$").captures(s.trim())?;
        let (owner, repo) = (m[2].to_string(), m[3].to_string());
        if [&owner, &repo].iter().any(|p| p.chars().all(|c| c == '.')) {
            return None;
        }
        let host = m.get(1).and_then(|h| normalize_host(h.as_str()));
        if host.as_deref().is_some_and(|h| !is_host(h)) {
            return None;
        }
        Some(Self { host, owner, repo })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PrRef {
    #[serde(flatten)]
    pub repo: RepoRef,
    pub number: u64,
}
impl PrRef {
    pub fn key(&self) -> String {
        format!("{}#{}", self.repo.key(), self.number)
    }
    /// `[host/]owner/repo#n`, o la URL del PR.
    pub fn parse(s: &str) -> Option<Self> {
        let m = regex!(r"^(.+?)(?:#|/pull/)(\d+)(?:[/?#].*)?$").captures(s.trim())?;
        Some(Self { repo: RepoRef::parse(&m[1])?, number: m[2].parse().ok()? })
    }
}

pub fn normalize_host(s: &str) -> Option<String> {
    let h = s.trim().to_lowercase();
    let h = h.strip_prefix("https://").or_else(|| h.strip_prefix("http://")).unwrap_or(&h);
    let h = h.split('/').next().unwrap_or("");
    (!h.is_empty() && h != DOTCOM && h != "www.github.com").then(|| h.to_string())
}
pub fn is_host(s: &str) -> bool {
    regex!(r"^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$").is_match(s)
}

/// Un repo en el buscador.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoItem {
    #[serde(flatten)]
    pub repo: RepoRef,
    pub private: bool,
    pub pushed_at: Option<String>,
    pub open_prs: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Side {
    Left,
    Right,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrListItem {
    #[serde(flatten)]
    pub pr: PrRef,
    pub title: String,
    #[serde(default)]
    pub head_ref: String,
    #[serde(default)]
    pub head_sha: String,
    pub author: String,
    pub is_draft: bool,
    pub updated_at: String,
    pub state: String,
    pub additions: u64,
    pub deletions: u64,
    pub changed_files: u64,
    pub review_decision: Option<String>,
    pub checks: Option<String>,
    pub comments: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileStatus {
    Added,
    Removed,
    Modified,
    Renamed,
    Copied,
    Changed,
    Unchanged,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    pub old_path: String,
    pub status: FileStatus,
    pub additions: u64,
    pub deletions: u64,
    pub patch: Option<String>,
    pub viewed: bool,
    /// Solo en archivos del disco: cambia cuando se edita el archivo.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthorKind {
    User,
    Agent,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Author {
    pub kind: AuthorKind,
    pub name: String,
}
impl Author {
    pub fn user(name: impl Into<String>) -> Self {
        Self { kind: AuthorKind::User, name: name.into() }
    }
    pub fn agent(name: impl Into<String>) -> Self {
        Self { kind: AuthorKind::Agent, name: name.into() }
    }
    pub fn is_agent(&self) -> bool {
        self.kind == AuthorKind::Agent
    }
}

/// local: nunca sale a GitHub. draft: sale con el review. held: espera el OK de la persona.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Local,
    Draft,
    Held,
    Queued,
    Sending,
    Sent,
    Failed,
    /// Solo en lo que se muestra: ya está en GitHub.
    Remote,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    Local,
    /// Lo propuso un agente y la persona todavía no lo aceptó.
    Proposed,
    Draft,
    Github,
}

/// Un comentario tal como lo ven la UI y los agentes, venga de GitHub o del disco.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub author: Author,
    /// Escrito por el dueño de esta instalación (y no por un tercero en GitHub).
    pub mine: bool,
    pub body: String,
    pub created_at: String,
    pub sync: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: String,
    pub path: String,
    pub side: Side,
    pub line: Option<u32>,
    pub start_line: Option<u32>,
    pub original_line: Option<u32>,
    pub resolved: bool,
    pub outdated: bool,
    pub visibility: Visibility,
    /// Una persona dijo lo último y le corresponde contestar a tu agente.
    pub awaits_agent: bool,
    pub comments: Vec<Comment>,
    /// Un agente propuso resolverlo y espera tu OK (id de la op).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_resolve: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineItem {
    pub id: String,
    pub kind: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Commit {
    pub sha: String,
    pub parent: Option<String>,
    pub message: String,
    pub author: String,
    pub date: String,
}
/// Un commit que tocó un archivo, con el nombre que tenía ahí.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FileCommit {
    pub sha: String,
    pub path: String,
}
/// La arquitectura a lo largo del PR, dibujada por un agente.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Architecture {
    pub agent: String,
    /// Head del PR cuando se dibujó.
    pub head: String,
    pub created_at: String,
    pub summary: String,
    /// Mermaid de cómo era antes del PR.
    pub before: String,
    /// Solo los commits que la cambian, en orden.
    pub steps: Vec<ArchitectureStep>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ArchitectureStep {
    pub sha: String,
    pub summary: String,
    /// El diagrama completo, como queda después del commit.
    pub diagram: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Check {
    pub name: String,
    pub status: String,
    pub url: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteComment {
    pub id: String,
    pub review_id: Option<String>,
    pub login: String,
    pub mine: bool,
    pub body: String,
    pub created_at: String,
    pub pending: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteThread {
    pub id: String,
    pub path: String,
    pub side: Side,
    pub line: Option<u32>,
    pub start_line: Option<u32>,
    pub original_line: Option<u32>,
    pub resolved: bool,
    pub outdated: bool,
    pub comments: Vec<RemoteComment>,
}

/// Foto de GitHub. La escribe únicamente la app.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(flatten)]
    pub item: PrListItem,
    pub id: String,
    pub url: String,
    pub body: String,
    pub viewer: String,
    pub base_ref: String,
    pub head_owner: Option<String>,
    pub base_sha: String,
    pub merge_base_sha: String,
    pub last_reviewed_sha: Option<String>,
    pub has_remote_pending_review: bool,
    pub files: Vec<ChangedFile>,
    pub commits: Vec<Commit>,
    pub timeline: Vec<TimelineItem>,
    pub check_runs: Vec<Check>,
    pub threads: Vec<RemoteThread>,
    /// id local de un thread creado acá -> node id en GitHub
    pub aliases: BTreeMap<String, String>,
    pub synced_at: String,
}

/// Una acción que nació acá. Cada una es un archivo en `ops/`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Op {
    pub id: String,
    pub created_at: String,
    pub author: Author,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_id: Option<String>,
    #[serde(flatten)]
    pub action: Action,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Action {
    Thread(NewThread),
    #[serde(rename_all = "camelCase")]
    Reply {
        thread_id: String,
        body: String,
    },
    #[serde(rename_all = "camelCase")]
    Resolve {
        thread_id: String,
        resolved: bool,
    },
    Comment {
        body: String,
    },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewThread {
    pub thread_id: String,
    pub path: String,
    pub side: Side,
    pub line: u32,
    pub start_line: Option<u32>,
    pub body: String,
    /// Commit al que se refieren las líneas.
    #[serde(default)]
    pub sha: String,
    /// El código cambió y no se encontró dónde quedó.
    #[serde(default, skip_serializing_if = "is_false")]
    pub outdated: bool,
}
impl Op {
    pub fn thread_id(&self) -> Option<&str> {
        match &self.action {
            Action::Thread(NewThread { thread_id, .. })
            | Action::Reply { thread_id, .. }
            | Action::Resolve { thread_id, .. } => Some(thread_id),
            Action::Comment { .. } => None,
        }
    }
    pub fn body(&self) -> Option<&str> {
        match &self.action {
            Action::Thread(NewThread { body, .. }) | Action::Reply { body, .. } | Action::Comment { body } => {
                Some(body)
            }
            Action::Resolve { .. } => None,
        }
    }
    pub fn as_thread(&self) -> Option<&NewThread> {
        if let Action::Thread(t) = &self.action { Some(t) } else { None }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// auto: lo que responde un agente se publica solo. approve: espera un OK en la app.
    pub agent_replies: String,
    pub repos: Vec<String>,
    /// Servidores de GitHub Enterprise, además de github.com.
    pub hosts: Vec<String>,
    /// `RepoRef::key` en minúsculas -> carpeta donde está clonado.
    pub checkouts: BTreeMap<String, String>,
    /// `RepoRef::key` en minúsculas -> links y archivos que los agentes leen como contexto.
    pub context: BTreeMap<String, Vec<String>>,
    /// Agentes propios para pedir reviews, además de los que se detectan solos.
    pub reviewers: Vec<CustomReviewer>,
    pub editor: String,
    pub theme: String,
    /// Fuentes instaladas en la máquina. Vacío: la de siempre.
    pub ui_font: String,
    pub code_font: String,
    pub code_size: f64,
}
/// `command` corre en una shell: recibe el pedido por stdin y contesta por stdout.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomReviewer {
    pub name: String,
    pub command: String,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            agent_replies: "auto".into(),
            repos: vec![],
            hosts: vec![],
            checkouts: BTreeMap::new(),
            context: BTreeMap::new(),
            reviewers: vec![],
            editor: "idea".into(),
            theme: "system".into(),
            ui_font: String::new(),
            code_font: String::new(),
            code_size: 13.0,
        }
    }
}
