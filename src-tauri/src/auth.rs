//! De dónde sale el token de cada servidor.
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{Child, ChildStderr, Command};

use crate::shell;
use crate::types::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Env,
    Saved,
    Gh,
}

/// Servidores en los que ya hay sesión de `gh`: son las claves de primer nivel de hosts.yml.
pub fn gh_hosts() -> Vec<String> {
    let dir =
        std::env::var_os("GH_CONFIG_DIR").map(Into::into).or_else(|| Some(std::env::home_dir()?.join(".config/gh")));
    let yml =
        dir.and_then(|d: std::path::PathBuf| std::fs::read_to_string(d.join("hosts.yml")).ok()).unwrap_or_default();
    regex!(r#"(?m)^"?([^\s"\x23]+?)"?:\s*$"#)
        .captures_iter(&yml)
        .filter_map(|m| normalize_host(&m[1]))
        .filter(|h| is_host(h))
        .collect()
}

/// Orden: DRAFTY_TOKEN (solo github.com), el token guardado en el llavero del sistema, y si no la sesión de `gh`.
pub async fn find_token(host: Option<&str>) -> Option<(String, Source)> {
    if let (None, Some(token)) = (host, std::env::var("DRAFTY_TOKEN").ok().filter(|t| !t.is_empty())) {
        return Some((token, Source::Env));
    }
    let name = host.unwrap_or(DOTCOM);
    if let Some(token) = keychain::read(name).await {
        return Some((token, Source::Saved));
    }
    gh_token(host).await.map(|t| (t, Source::Gh))
}
/// El token de la sesión de `gh`. Puede estar renovándolo, y cortarlo ahí pierde la sesión: si tarda no se lo mata.
pub async fn gh_token(host: Option<&str>) -> Option<String> {
    let run = Command::new("gh")
        .args(["auth", "token", "--hostname", host.unwrap_or(DOTCOM)])
        .env("PATH", shell::path().await)
        .stdin(Stdio::null())
        .output();
    let out = tokio::time::timeout(Duration::from_secs(20), run).await.ok()?.ok()?;
    let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !token.is_empty()).then_some(token)
}

/// Entrar desde el navegador. Lo maneja `gh`, que ya está registrado en github.com y en cada GitHub Enterprise.
pub struct BrowserLogin {
    pub code: String,
    pub url: String,
    child: Child,
    lines: Lines<BufReader<ChildStderr>>,
}
impl BrowserLogin {
    pub async fn start(host: Option<&str>) -> Result<Self> {
        let Some(gh) = shell::find("gh").await else {
            bail!(
                "Signing in with the browser needs the GitHub CLI (https://cli.github.com). You can also paste a token."
            )
        };
        let mut child = Command::new(gh)
            .args(["auth", "login", "--web", "--skip-ssh-key", "--hostname", host.unwrap_or(DOTCOM)])
            .env("PATH", shell::path().await)
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let mut lines = BufReader::new(child.stderr.take().unwrap()).lines();
        let (mut code, mut seen) = (None, vec![]);
        let read = async {
            while let Some(line) = lines.next_line().await? {
                code = code
                    .take()
                    .or_else(|| Some(regex!(r"\b([A-Z0-9]{4}-[A-Z0-9]{4})\b").captures(&line)?[1].to_string()));
                if let (Some(code), Some(url)) = (&code, regex!(r"https://\S+").find(&line)) {
                    return Ok((code.clone(), url.as_str().to_string()));
                }
                seen.push(line);
            }
            bail!("gh could not start the sign-in: {}", seen.join(" ").trim())
        };
        let (code, url) = tokio::time::timeout(Duration::from_secs(30), read)
            .await
            .context("gh took too long to start the sign-in")??;
        Ok(Self { code, url, child, lines })
    }
    /// Espera a que la persona termine en el navegador.
    pub async fn finish(mut self) -> Result<()> {
        let mut last = String::new();
        while let Some(line) = self.lines.next_line().await? {
            if !line.trim().is_empty() {
                last = line;
            }
        }
        if !self.child.wait().await?.success() {
            bail!("The sign-in did not finish: {last}");
        }
        Ok(())
    }
}
pub async fn save_token(host: Option<&str>, token: &str) -> Result<()> {
    keychain::write(host.unwrap_or(DOTCOM), token).await
}
pub async fn forget_token(host: Option<&str>) {
    keychain::delete(host.unwrap_or(DOTCOM)).await
}

// El Keychain en macOS, el llavero del escritorio (GNOME Keyring, KWallet) en Linux.
// Puede frenar a preguntarle a la persona: va en un thread aparte.
mod keychain {
    use anyhow::{Result, anyhow};
    use tokio::task::spawn_blocking;

    fn entry(host: &str) -> keyring::Result<keyring::Entry> {
        keyring::Entry::new("Drafty", host)
    }
    pub async fn read(host: &str) -> Option<String> {
        let host = host.to_string();
        spawn_blocking(move || entry(&host).and_then(|e| e.get_password()).ok()).await.ok()?
    }
    pub async fn write(host: &str, token: &str) -> Result<()> {
        let (host, token) = (host.to_string(), token.to_string());
        spawn_blocking(move || entry(&host).and_then(|e| e.set_password(&token)))
            .await?
            .map_err(|e| anyhow!("Could not save the token in the system keychain ({e}). Use `gh auth login` instead."))
    }
    pub async fn delete(host: &str) {
        let host = host.to_string();
        let _ = spawn_blocking(move || entry(&host).and_then(|e| e.delete_credential())).await;
    }
}
