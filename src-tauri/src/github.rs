use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use futures::FutureExt;
use futures::future::{BoxFuture, Either, try_join, try_join3};
use reqwest::{Client, Method, Response, header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::store::iso;
use crate::types::*;

type Renew = dyn Fn() -> BoxFuture<'static, Option<String>> + Send + Sync;

#[derive(Debug)]
pub struct GitHubError {
    pub message: String,
    pub status: u16,
    /// Seguro que GitHub no lo procesó, así que se puede reintentar sin duplicar.
    pub not_sent: bool,
    /// Se cortó en el camino y no se sabe si llegó.
    pub uncertain: bool,
}
impl fmt::Display for GitHubError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for GitHubError {}

/// Cada query en su archivo: los tests las validan contra el schema oficial.
mod queries {
    pub const VIEWER: &str = "query { viewer { login } }";
    pub const SEARCH: &str = include_str!("queries/search.graphql");
    pub const REPOS: &str = include_str!("queries/repos.graphql");
    pub const FIND_REPOS: &str = include_str!("queries/find_repos.graphql");
    pub const PR: &str = include_str!("queries/pr.graphql");
    pub const THREADS: &str = include_str!("queries/threads.graphql");
    pub const VIEWED: &str = include_str!("queries/viewed.graphql");
    pub const ADD_REVIEW: &str = include_str!("queries/add_review.graphql");
    pub const ADD_REPLY: &str = include_str!("queries/add_reply.graphql");
    pub const RESOLVE: &str = include_str!("queries/resolve.graphql");
    pub const UNRESOLVE: &str = include_str!("queries/unresolve.graphql");
    pub const ADD_COMMENT: &str = include_str!("queries/add_comment.graphql");
    pub const MARK_VIEWED: &str = include_str!("queries/mark_viewed.graphql");
    pub const UNMARK_VIEWED: &str = include_str!("queries/unmark_viewed.graphql");
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewThreadInput {
    pub path: String,
    pub side: Side,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_side: Option<Side>,
    pub body: String,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ReviewEvent {
    Comment,
    Approve,
    RequestChanges,
}

pub struct Comparison {
    pub merge_base: String,
    pub files: Vec<ChangedFile>,
}

#[derive(Clone)]
pub struct GitHub {
    pub host: Option<String>,
    token: Arc<Mutex<String>>,
    renew: Option<Arc<Renew>>,
    rest_url: String,
    graphql_url: String,
    http: Client,
}

/// Los overrides son para tests y demo: DRAFTY_API, y DRAFTY_ENDPOINTS como {"host": "http://…"}.
fn endpoints(host: Option<&str>) -> (String, String) {
    let Some(host) = host else {
        let api = std::env::var("DRAFTY_API")
            .ok()
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| "https://api.github.com".into());
        return (api.clone(), format!("{api}/graphql"));
    };
    let overrides: HashMap<String, String> =
        std::env::var("DRAFTY_ENDPOINTS").ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let base = overrides.get(host).cloned().unwrap_or_else(|| format!("https://{host}"));
    (format!("{base}/api/v3"), format!("{base}/api/graphql"))
}

fn percent_encode_path(path: &str) -> String {
    path.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

impl GitHub {
    /// reqwest valida los certificados con el sistema y usa su proxy: con un GitHub on-prem suele hacer falta.
    pub fn new(token: &str, host: Option<&str>) -> Result<Self> {
        let (rest_url, graphql_url) = endpoints(host);
        Self::at(token, host, rest_url, graphql_url)
    }
    pub fn at(token: &str, host: Option<&str>, rest_url: String, graphql_url: String) -> Result<Self> {
        let http = Client::builder()
            .user_agent("drafty")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            host: host.map(Into::into),
            token: Arc::new(Mutex::new(token.into())),
            renew: None,
            rest_url,
            graphql_url,
            http,
        })
    }
    /// De dónde sacar un token nuevo si GitHub rechaza el actual: los de `gh` vencen.
    pub fn renewing(mut self, renew: impl Fn() -> BoxFuture<'static, Option<String>> + Send + Sync + 'static) -> Self {
        self.renew = Some(Arc::new(renew));
        self
    }

    async fn request(&self, method: Method, url: String, accept: &str, body: Option<&Value>) -> Result<Response> {
        let token = self.token.lock().unwrap().clone();
        let first = self.send(method.clone(), url.clone(), accept, body, &token).await;
        // Un 401 no llegó a hacer nada, así que repetirlo es seguro.
        if let (Err(e), Some(renew)) = (&first, &self.renew)
            && e.downcast_ref::<GitHubError>().is_some_and(|e| e.status == 401)
            && let Some(new) = renew().await.filter(|t| *t != token)
        {
            *self.token.lock().unwrap() = new.clone();
            return self.send(method, url, accept, body, &new).await;
        }
        first
    }
    async fn send(
        &self,
        method: Method,
        url: String,
        accept: &str,
        body: Option<&Value>,
        token: &str,
    ) -> Result<Response> {
        let mut req = self.http.request(method, url).bearer_auth(token).header(header::ACCEPT, accept);
        if let Some(b) = body {
            req = req.json(b);
        }
        let res = req.send().await.map_err(|e| {
            let mut cause: &dyn std::error::Error = &e;
            while let Some(next) = cause.source() {
                cause = next;
            }
            let (host, not_sent) = (self.host.as_deref().unwrap_or("GitHub"), e.is_connect() || e.is_builder());
            GitHubError { message: format!("Can't reach {host} ({cause})"), status: 0, not_sent, uncertain: !not_sent }
        })?;
        let status = res.status().as_u16();
        if res.status().is_success() {
            return Ok(res);
        }
        let text = res.text().await.unwrap_or_default();
        let limited = status == 429 || (status == 403 && text.to_lowercase().contains("rate limit"));
        let detail = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v["message"].as_str().map(String::from))
            .unwrap_or_else(|| text.chars().take(300).collect());
        let message = match status {
            _ if limited => "GitHub rate limit; it will retry on its own".into(),
            401 => "The GitHub token is invalid or expired".into(),
            _ => format!("GitHub {status}: {detail}"),
        };
        Err(GitHubError { message, status, not_sent: limited || status == 401, uncertain: status >= 500 }.into())
    }

    async fn rest(&self, path: String) -> Result<Value> {
        let res =
            self.request(Method::GET, format!("{}{path}", self.rest_url), "application/vnd.github+json", None).await?;
        Ok(res.json().await?)
    }

    async fn gql(&self, query: &str, variables: Value) -> Result<Value> {
        match self.partial(query, variables).await? {
            (data, None) => Ok(data),
            (_, Some(e)) => Err(e.into()),
        }
    }
    /// Con los errores aparte: una organización que exige SSO deja huecos en una lista, pero el resto sirve.
    async fn partial(&self, query: &str, variables: Value) -> Result<(Value, Option<GitHubError>)> {
        let body = json!({ "query": query, "variables": variables });
        let res = self.request(Method::POST, self.graphql_url.clone(), "application/json", Some(&body)).await?;
        // Si la respuesta se corta a la mitad, la mutation pudo haber entrado.
        let mut out: Value = res.json().await.map_err(|e| GitHubError {
            message: format!("Incomplete response from GitHub ({e})"),
            status: 0,
            not_sent: false,
            uncertain: true,
        })?;
        let errors = out["errors"].take();
        let error = errors.as_array().filter(|e| !e.is_empty()).map(|errors| {
            let message = errors.iter().filter_map(|e| e["message"].as_str()).collect::<Vec<_>>().join("; ");
            let not_sent = errors.iter().any(|e| e["type"] == "RATE_LIMITED");
            GitHubError { message, status: 200, not_sent, uncertain: false }
        });
        Ok((out["data"].take(), error))
    }

    pub async fn viewer(&self) -> Result<String> {
        Ok(text(&self.gql(queries::VIEWER, json!({})).await?["viewer"]["login"]))
    }

    pub async fn search(&self, q: &str) -> Result<Vec<PrListItem>> {
        Ok(self.search_count(q).await?.0)
    }
    /// Los primeros 50, y cuántos hay en total.
    pub async fn search_count(&self, q: &str) -> Result<(Vec<PrListItem>, u64)> {
        let data = self.gql(queries::SEARCH, json!({ "q": q })).await?;
        let items = list(&data["search"]["nodes"])
            .filter(|n| n["number"].is_u64())
            .map(|n| list_item(n, self.repo_ref(&n["repository"])))
            .collect();
        Ok((items, data["search"]["issueCount"].as_u64().unwrap_or(0)))
    }

    fn repo_ref(&self, n: &Value) -> RepoRef {
        RepoRef { host: self.host.clone(), owner: text(&n["owner"]["login"]), repo: text(&n["name"]) }
    }
    fn repo_items(&self, nodes: &Value) -> Vec<RepoItem> {
        list(nodes)
            .filter(|n| n["name"].is_string())
            .map(|n| RepoItem {
                repo: self.repo_ref(n),
                private: n["isPrivate"] == true,
                pushed_at: optional(&n["pushedAt"]),
                open_prs: n["pullRequests"]["totalCount"].as_u64().unwrap_or(0),
            })
            .collect()
    }
    /// Los repos a los que llega la cuenta, del último push al más viejo. Hasta 500: al resto se llega con `find_repos`.
    pub async fn repos(&self) -> Result<(Vec<RepoItem>, Option<GitHubError>)> {
        let (mut out, mut error, mut after) = (vec![], None, Value::Null);
        for _ in 0..5 {
            let (data, e) = self.partial(queries::REPOS, json!({ "after": after })).await?;
            let page = &data["viewer"]["repositories"];
            out.extend(self.repo_items(&page["nodes"]));
            error = error.or(e);
            if page["pageInfo"]["hasNextPage"] != true {
                break;
            }
            after = page["pageInfo"]["endCursor"].clone();
        }
        Ok((out, error))
    }
    /// Busca en todo el servidor por nombre, o por `owner/nombre`.
    pub async fn find_repos(&self, q: &str) -> Result<(Vec<RepoItem>, Option<GitHubError>)> {
        let clean = |s: &str| s.chars().filter(|c| c.is_alphanumeric() || "-_.".contains(*c)).collect::<String>();
        let q = match q.trim().split_once('/') {
            Some((owner, name)) => format!("user:{} {} in:name fork:true", clean(owner), clean(name)),
            None => format!("{} in:name fork:true", q.split_whitespace().map(clean).collect::<Vec<_>>().join(" ")),
        };
        let (data, e) = self.partial(queries::FIND_REPOS, json!({ "q": q })).await?;
        Ok((self.repo_items(&data["search"]["nodes"]), e))
    }

    async fn pages(&self, query: &str, id: &str, field: &str) -> Result<Vec<Value>> {
        let (mut out, mut after) = (vec![], Value::Null);
        loop {
            let mut data = self.gql(query, json!({ "id": id, "after": after })).await?;
            let mut page = data["node"][field].take();
            if let Value::Array(nodes) = page["nodes"].take() {
                out.extend(nodes);
            }
            if page["pageInfo"]["hasNextPage"] != true {
                return Ok(out);
            }
            after = page["pageInfo"]["endCursor"].take();
        }
    }

    pub async fn threads(&self, pr_id: &str) -> Result<Vec<RemoteThread>> {
        Ok(self
            .pages(queries::THREADS, pr_id, "reviewThreads")
            .await?
            .iter()
            .map(|t| RemoteThread {
                id: text(&t["id"]),
                path: text(&t["path"]),
                side: if t["diffSide"] == "LEFT" { Side::Left } else { Side::Right },
                line: number(&t["line"]),
                start_line: number(&t["startLine"]),
                original_line: number(&t["originalLine"]),
                resolved: t["isResolved"] == true,
                outdated: t["isOutdated"] == true,
                comments: list(&t["comments"]["nodes"])
                    .map(|c| RemoteComment {
                        id: text(&c["id"]),
                        review_id: optional(&c["pullRequestReview"]["id"]),
                        login: login(&c["author"]),
                        mine: c["viewerDidAuthor"] == true,
                        body: text(&c["body"]),
                        created_at: text(&c["createdAt"]),
                        pending: c["state"] == "PENDING",
                    })
                    .collect(),
            })
            .collect())
    }

    async fn files(&self, r: &PrRef) -> Result<Vec<ChangedFile>> {
        let mut out = vec![];
        for page in 1..=30 {
            let batch = self
                .rest(format!(
                    "/repos/{}/{}/pulls/{}/files?per_page=100&page={page}",
                    r.repo.owner, r.repo.repo, r.number
                ))
                .await?;
            let n = out.len();
            out.extend(list(&batch).map(changed_file));
            if out.len() - n < 100 {
                break;
            }
        }
        Ok(out)
    }

    pub async fn compare(&self, r: &RepoRef, base: &str, head: &str) -> Result<Comparison> {
        let c = self.rest(format!("/repos/{}/{}/compare/{base}...{head}", r.owner, r.repo)).await?;
        Ok(Comparison {
            merge_base: text(&c["merge_base_commit"]["sha"]),
            files: list(&c["files"]).map(changed_file).collect(),
        })
    }

    /// Los commits que tocaron un archivo, hasta `head`. No sigue renames.
    pub async fn history(&self, r: &RepoRef, head: &str, path: &str) -> Result<Vec<String>> {
        let path = percent_encode_path(path);
        let found =
            self.rest(format!("/repos/{}/{}/commits?sha={head}&path={path}&per_page=100", r.owner, r.repo)).await?;
        Ok(list(&found).map(|c| text(&c["sha"])).collect())
    }

    /// path -> sha del blob, para comparar dos commits sin historia en común.
    pub async fn tree(&self, r: &RepoRef, sha: &str) -> Result<HashMap<String, String>> {
        let t = self.rest(format!("/repos/{}/{}/git/trees/{sha}?recursive=1", r.owner, r.repo)).await?;
        Ok(list(&t["tree"]).filter(|e| e["type"] == "blob").map(|e| (text(&e["path"]), text(&e["sha"]))).collect())
    }

    pub async fn content(&self, r: &RepoRef, sha: &str, path: &str) -> Result<String> {
        let url =
            format!("{}/repos/{}/{}/contents/{}?ref={sha}", self.rest_url, r.owner, r.repo, percent_encode_path(path));
        match self.request(Method::GET, url, "application/vnd.github.raw", None).await {
            Ok(res) => Ok(String::from_utf8_lossy(&res.bytes().await?).into_owned()),
            Err(e) if e.downcast_ref::<GitHubError>().is_some_and(|e| e.status == 404) => Ok(String::new()),
            Err(e) => Err(e),
        }
    }

    /// Un issue o PR como texto, para usarlo de contexto.
    pub async fn issue(&self, r: &RepoRef, number: &str) -> Result<String> {
        let i = self.rest(format!("/repos/{}/{}/issues/{number}", r.owner, r.repo)).await?;
        Ok(format!("# {} (#{number})\n\n{}\n", text(&i["title"]), text(&i["body"])))
    }

    pub async fn pull_request(&self, r: &PrRef, prev: Option<Snapshot>) -> Result<Snapshot> {
        let data =
            self.gql(queries::PR, json!({ "owner": r.repo.owner, "repo": r.repo.repo, "number": r.number })).await?;
        let p = &data["repository"]["pullRequest"];
        if p.is_null() {
            return Err(anyhow!("Could not find {}", r.key()));
        }
        let (id, base, head) = (text(&p["id"]), text(&p["baseRefOid"]), text(&p["headRefOid"]));
        let (aliases, same_code) = match prev {
            Some(s) => {
                (s.aliases, (s.item.head_sha == head && s.base_sha == base).then_some((s.files, s.merge_base_sha)))
            }
            None => Default::default(),
        };
        let code = match same_code {
            Some(c) => Either::Left(async { Ok(c) }),
            None => Either::Right(try_join(
                self.files(r),
                self.compare(&r.repo, &base, &head).map(|c| c.map(|c| c.merge_base)),
            )),
        };
        let (threads, viewed, (mut files, merge_base_sha)) =
            try_join3(self.threads(&id), self.pages(queries::VIEWED, &id, "files"), code).await?;
        let viewed: Vec<String> =
            viewed.iter().filter(|f| f["viewerViewedState"] == "VIEWED").map(|f| text(&f["path"])).collect();
        for f in &mut files {
            f.viewed = viewed.contains(&f.path);
        }
        let item = |kind: &str, v: &Value| TimelineItem {
            id: text(&v["id"]),
            kind: kind.into(),
            author: login(&v["author"]),
            body: text(&v["body"]),
            created_at: text(&v["createdAt"]),
            state: optional(&v["state"]),
        };
        let mut timeline: Vec<_> = list(&p["comments"]["nodes"])
            .map(|c| item("comment", c))
            .chain(
                list(&p["reviews"]["nodes"])
                    .filter(|v| v["state"] != "PENDING" && (v["body"] != "" || v["state"] != "COMMENTED"))
                    .map(|v| item("review", v)),
            )
            .collect();
        timeline.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        let latest = &p["viewerLatestReview"];
        let rollup = &p["commits"]["nodes"][0]["commit"]["statusCheckRollup"];
        Ok(Snapshot {
            item: list_item(p, r.repo.clone()),
            url: text(&p["url"]),
            body: text(&p["body"]),
            viewer: text(&data["viewer"]["login"]),
            base_ref: text(&p["baseRefName"]),
            head_owner: optional(&p["headRepositoryOwner"]["login"]),
            last_reviewed_sha: optional(&latest["commit"]["oid"]).filter(|_| latest["state"] != "PENDING"),
            has_remote_pending_review: list(&p["pending"]["nodes"]).any(|n| n["viewerDidAuthor"] == true),
            commits: list(&p["history"]["nodes"])
                .map(|n| &n["commit"])
                .map(|c| Commit {
                    sha: text(&c["oid"]),
                    parent: optional(&c["parents"]["nodes"][0]["oid"]),
                    message: text(&c["messageHeadline"]),
                    author: text(&c["author"]["name"]),
                    date: text(&c["committedDate"]),
                })
                .collect(),
            check_runs: list(&rollup["contexts"]["nodes"])
                .map(|c| {
                    if c["__typename"] == "CheckRun" {
                        Check {
                            name: text(&c["name"]),
                            status: optional(&c["conclusion"]).unwrap_or_else(|| text(&c["status"])),
                            url: optional(&c["detailsUrl"]),
                        }
                    } else {
                        Check { name: text(&c["context"]), status: text(&c["state"]), url: optional(&c["targetUrl"]) }
                    }
                })
                .collect(),
            id,
            base_sha: base,
            merge_base_sha,
            files,
            timeline,
            threads,
            aliases,
            synced_at: iso(Utc::now()),
        })
    }

    pub async fn submit_review(
        &self,
        pr_id: &str,
        commit: &str,
        event: ReviewEvent,
        body: &str,
        threads: &[ReviewThreadInput],
    ) -> Result<String> {
        let body = (!body.is_empty()).then_some(body);
        let data = self.gql(queries::ADD_REVIEW, json!({ "input": { "pullRequestId": pr_id, "commitOID": commit, "event": event, "body": body, "threads": threads } })).await?;
        created(&data["addPullRequestReview"]["pullRequestReview"]["id"])
    }
    pub async fn reply(&self, thread_id: &str, body: &str) -> Result<String> {
        let data = self
            .gql(queries::ADD_REPLY, json!({ "input": { "pullRequestReviewThreadId": thread_id, "body": body } }))
            .await?;
        created(&data["addPullRequestReviewThreadReply"]["comment"]["id"])
    }
    pub async fn add_comment(&self, pr_id: &str, body: &str) -> Result<String> {
        let data = self.gql(queries::ADD_COMMENT, json!({ "input": { "subjectId": pr_id, "body": body } })).await?;
        created(&data["addComment"]["commentEdge"]["node"]["id"])
    }
    pub async fn set_resolved(&self, thread_id: &str, resolved: bool) -> Result<()> {
        self.gql(if resolved { queries::RESOLVE } else { queries::UNRESOLVE }, json!({ "id": thread_id }))
            .await
            .map(drop)
    }
    pub async fn set_viewed(&self, pr_id: &str, path: &str, viewed: bool) -> Result<()> {
        self.gql(
            if viewed { queries::MARK_VIEWED } else { queries::UNMARK_VIEWED },
            json!({ "id": pr_id, "path": path }),
        )
        .await
        .map(drop)
    }
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().into()
}
fn optional(v: &Value) -> Option<String> {
    v.as_str().map(Into::into)
}
fn number(v: &Value) -> Option<u32> {
    v.as_u64().and_then(|n| n.try_into().ok())
}
fn list(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}
/// Las cuentas borradas vienen sin autor.
fn login(author: &Value) -> String {
    author["login"].as_str().unwrap_or("ghost").into()
}
fn created(id: &Value) -> Result<String> {
    optional(id).context("GitHub did not return the id of what was created")
}
fn list_item(n: &Value, repo: RepoRef) -> PrListItem {
    let count = |k: &str| n[k].as_u64().unwrap_or_default();
    PrListItem {
        pr: PrRef { repo, number: count("number") },
        title: text(&n["title"]),
        head_ref: text(&n["headRefName"]),
        head_sha: text(&n["headRefOid"]),
        author: login(&n["author"]),
        is_draft: n["isDraft"] == true,
        state: text(&n["state"]),
        updated_at: text(&n["updatedAt"]),
        additions: count("additions"),
        deletions: count("deletions"),
        changed_files: count("changedFiles"),
        comments: count("totalCommentsCount"),
        review_decision: optional(&n["reviewDecision"]),
        checks: optional(&n["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"]),
    }
}
fn changed_file(f: &Value) -> ChangedFile {
    let path = text(&f["filename"]);
    ChangedFile {
        old_path: optional(&f["previous_filename"]).unwrap_or_else(|| path.clone()),
        path,
        status: serde_json::from_value(f["status"].clone()).unwrap_or(FileStatus::Modified),
        additions: f["additions"].as_u64().unwrap_or_default(),
        deletions: f["deletions"].as_u64().unwrap_or_default(),
        patch: optional(&f["patch"]),
        viewed: false,
        version: None,
    }
}
