use std::io::Read;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use serde_json::json;

use crate::agent::{AgentThread, Filter, list_threads, propose_comment, resolve_pr, wait_for_pending};
use crate::store::{Store, clean_agent_name, default_root};
use crate::types::*;

const HELP: &str = "drafty: code review comments for coding agents. All local, no calls to GitHub.

  drafty                                open the app
  drafty list [--open|--all]            threads waiting for a reply (or open ones, or all)
  drafty show <thread>                  one thread with its code
  drafty reply <thread> <text|->        reply (\"-\" reads from stdin)
  drafty resolve <thread>               mark as resolved
  drafty comment <file>:<line> <text>   propose a new comment (the reviewer decides whether to use it)
  drafty wait [--timeout 600]           wait until there are comments to answer
  drafty context                        project docs the user linked for agents
  drafty prs                            synced PRs
  drafty mcp                            MCP server over stdio

  --pr owner/repo#n   defaults to the PR of the current branch
  --as <name>         agent name (or DRAFTY_AGENT)
  --json              JSON output

Bodies are Markdown, with ```mermaid diagrams. To draw a change, open the block with
```diff mermaid and write one diagram as a unified diff (lines start with space, - or +).";

#[derive(Default)]
struct Args {
    words: Vec<String>,
    pr: Option<String>,
    name: Option<String>,
    timeout: Option<String>,
    json: bool,
    filter: Filter,
    help: bool,
}
fn parse(mut args: impl Iterator<Item = String>) -> Result<Args> {
    let mut out = Args::default();
    while let Some(a) = args.next() {
        let (flag, inline) = match a.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_string(), Some(v.to_string())),
            _ => (a, None),
        };
        let mut value = || inline.clone().or_else(|| args.next()).with_context(|| format!("Missing value for {flag}"));
        match flag.as_str() {
            "--pr" => out.pr = Some(value()?),
            "--as" => out.name = Some(value()?),
            "--timeout" => out.timeout = Some(value()?),
            "--json" => out.json = true,
            "--open" => out.filter = Filter::Open,
            "--all" => out.filter = Filter::All,
            "--help" | "-h" => out.help = true,
            "--" => out.words.extend(args.by_ref()),
            f if f.len() > 1 && f.starts_with('-') => bail!("Unknown option: {f}"),
            _ => out.words.push(flag),
        }
    }
    Ok(out)
}

fn print_thread(t: &AgentThread) {
    let mut flags = vec![];
    if t.awaiting_reply {
        flags.push("PENDING")
    }
    if t.resolved {
        flags.push("resolved")
    }
    if t.outdated {
        flags.push("outdated")
    }
    match t.visibility {
        Visibility::Local => flags.push("local"),
        Visibility::Draft => flags.push("draft"),
        Visibility::Proposed => flags.push("proposed"),
        Visibility::Github => {}
    }
    println!(
        "\n{}  {}:{}{}{}",
        t.thread,
        t.file,
        t.line.map_or("?".into(), |l| l.to_string()),
        if t.side == "old" { " (old version)" } else { "" },
        if flags.is_empty() { String::new() } else { format!("  [{}]", flags.join(", ")) },
    );
    if let Some(code) = &t.code {
        println!("{code}");
    }
    for c in &t.comments {
        let role = match c.role {
            "reviewer" => "reviewer",
            "agent" => "agent",
            _ => "third party",
        };
        println!("  {} ({role}): {}", c.from, c.body.replace('\n', "\n    "));
    }
}

pub fn run(args: impl Iterator<Item = String>) -> Result<()> {
    let a = parse(args)?;
    let mut words = a.words.iter().map(String::as_str);
    let Some(cmd) = words.next().filter(|_| !a.help) else {
        println!("{HELP}");
        return Ok(());
    };
    let store = Store::new(default_root()?);
    if cmd == "mcp" {
        return crate::mcp::run(store);
    }
    if cmd == "prs" {
        let prs = store.list_prs();
        if a.json {
            println!("{}", json!(prs.iter().map(|p| json!({ "pr": p.item.pr.key(), "title": p.item.title, "branch": p.item.head_ref, "state": p.item.state })).collect::<Vec<_>>()));
        } else {
            prs.iter().for_each(|p| println!("{}  {}  {}", p.item.pr.key(), p.item.head_ref, p.item.title));
        }
        return Ok(());
    }
    if !["list", "show", "reply", "resolve", "comment", "wait", "context"].contains(&cmd) {
        bail!("Unknown command: {cmd}\n\n{HELP}");
    }

    let pr = resolve_pr(&store, &std::env::current_dir()?, a.pr.as_deref())?;
    let author =
        Author::agent(clean_agent_name(&a.name.or_else(|| std::env::var("DRAFTY_AGENT").ok()).unwrap_or_default()));
    let print = |threads: Vec<AgentThread>, empty: &str| -> Result<()> {
        if a.json {
            println!("{}", serde_json::to_string_pretty(&threads)?);
        } else if threads.is_empty() {
            println!("{empty}");
        } else {
            println!("{}", pr.key());
            threads.iter().for_each(print_thread);
        }
        Ok(())
    };
    let (target, text) = (words.next(), words.next());
    let target = || target.ok_or_else(|| anyhow!("Missing argument: drafty {cmd} <…>"));
    let text = || -> Result<String> {
        let body = match text {
            Some("-") => {
                let mut s = String::new();
                std::io::stdin().read_to_string(&mut s)?;
                s
            }
            t => t.unwrap_or_default().into(),
        };
        if body.trim().is_empty() {
            bail!("Missing text")
        }
        Ok(body.trim().into())
    };
    match cmd {
        "list" => print(list_threads(&store, &pr, a.filter), "Nothing pending."),
        "show" => {
            let id = store.thread(&pr, target()?)?.id;
            print(list_threads(&store, &pr, Filter::All).into_iter().filter(|t| t.thread == id).collect(), "")
        }
        "wait" => {
            let secs = a.timeout.as_deref().unwrap_or("600").parse().context("--timeout is in seconds")?;
            print(
                wait_for_pending(&store, &pr, Duration::from_secs(secs), &AtomicBool::new(false)),
                "Timed out with no new comments.",
            )
        }
        "reply" => {
            println!(
                "{}",
                match store.reply(&pr, target()?, &text()?, &author)? {
                    Status::Local => "Saved (local thread).",
                    Status::Held => "Saved. Waiting for the reviewer's OK.",
                    _ => "Saved. The app will publish it to GitHub.",
                }
            );
            Ok(())
        }
        "context" => {
            let items = crate::context::cached(&store, &pr.repo);
            if a.json {
                println!("{}", serde_json::to_string_pretty(&items)?);
            } else {
                items.iter().for_each(|i| println!("{}  {}", i.path.as_deref().unwrap_or("(unavailable)"), i.source));
            }
            Ok(())
        }
        "resolve" => {
            store.resolve(&pr, target()?, true, &author)?;
            println!("Done.");
            Ok(())
        }
        _ => {
            let (path, line) = target()?
                .rsplit_once(':')
                .and_then(|(p, l)| Some((p, l.parse().ok()?)))
                .context("Usage: drafty comment src/file.ts:42 \"text\"")?;
            println!("{}", propose_comment(&store, &pr, path, line, None, &text()?, &author)?);
            Ok(())
        }
    }
}
