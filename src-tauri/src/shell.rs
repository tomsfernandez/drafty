//! Una app abierta desde el Finder o el menú del escritorio no hereda el PATH de la shell, y ahí es donde están `gh` y los agentes.
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;
use tokio::sync::OnceCell;

/// El PATH de la persona: el del proceso, más el de su shell de login, más los lugares de siempre.
pub async fn path() -> &'static OsString {
    static PATH: OnceCell<OsString> = OnceCell::const_new();
    PATH.get_or_init(|| async {
        let mut dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
        let shell = std::env::var_os("SHELL")
            .unwrap_or_else(|| if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/bash" }.into());
        // Interactiva también, porque nvm y compañía se configuran en .zshrc. Las marcas separan el PATH de lo que impriman.
        let run = Command::new(shell)
            .args(["-ilc", "printf '<<%s>>' \"$(printenv PATH)\""])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output();
        if let Ok(Ok(o)) = tokio::time::timeout(Duration::from_secs(8), run).await {
            let out = String::from_utf8_lossy(&o.stdout);
            if let Some(p) = out.rsplit_once("<<").and_then(|(_, p)| p.split_once(">>")) {
                dirs.extend(std::env::split_paths(p.0));
            }
        }
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
        if let Some(home) = std::env::home_dir() {
            dirs.extend([".local/bin", ".claude/local", ".npm-global/bin", ".bun/bin"].map(|d| home.join(d)));
        }
        let mut seen = std::collections::HashSet::new();
        dirs.retain(|d| d.is_absolute() && seen.insert(d.clone()));
        std::env::join_paths(dirs).unwrap_or_default()
    })
    .await
}

pub async fn find(program: &str) -> Option<PathBuf> {
    std::env::split_paths(path().await).map(|d| d.join(program)).find(|p| is_executable(p))
}
fn is_executable(p: &std::path::Path) -> bool {
    #[cfg(unix)]
    return p
        .metadata()
        .is_ok_and(|m| m.is_file() && std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o111 != 0);
    #[cfg(not(unix))]
    p.is_file()
}
