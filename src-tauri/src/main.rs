#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod app;

/// Un solo binario: con argumentos es la CLI (y el servidor MCP), sin argumentos es la app.
fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = if args.is_empty() { app::run() } else { drafty_core::cli::run(args.into_iter()) };
    match result {
        Ok(()) => 0.into(),
        Err(e) => {
            eprintln!("{e:#}");
            1.into()
        }
    }
}
