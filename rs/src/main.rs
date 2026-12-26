//! Native papercuts CLI. The mirror and Markdown logs remain compatible with the Bun version.
use serde_json::{Value as Json, json};
use std::{
    cmp::Ordering,
    env, fs,
    io::{self, IsTerminal, Read},
    path::{Component, Path, PathBuf},
};
type Result<T, E = Box<dyn std::error::Error>> = std::result::Result<T, E>;
macro_rules! re {
    ($p:literal) => {{
        static R: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($p).unwrap());
        &*R
    }};
}
mod core;
mod date;
mod identity;
mod lifecycle;
mod report;
mod store;
fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn home() -> PathBuf {
    identity::get("HOME")
        .or_else(|| identity::get("USERPROFILE"))
        .map(PathBuf::from)
        .or_else(env::home_dir)
        .unwrap_or_default()
}
fn absolute(p: &Path) -> PathBuf {
    let p = if p.is_absolute() {
        p.to_owned()
    } else {
        env::current_dir().unwrap().join(p)
    };
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            _ => out.push(c.as_os_str()),
        }
    }
    out
}
fn root(cwd: &Path) -> &Path {
    cwd.ancestors()
        .find(|d| d.join(".git").exists())
        .unwrap_or(cwd)
}
fn one(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn collate(a: &str, b: &str) -> Ordering {
    use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
    static COLLATOR: std::sync::LazyLock<CollatorBorrowed<'static>> =
        std::sync::LazyLock::new(|| {
            Collator::try_new(Default::default(), CollatorOptions::default())
                .expect("compiled collation data")
        });
    COLLATOR.compare(a, b)
}
#[derive(Default)]
struct Options {
    verb: String,
    terms: Vec<String>,
    tags: Vec<String>,
    files: Vec<String>,
    agent: Option<String>,
    model: Option<String>,
    about: Option<String>,
    note: Option<String>,
    since: Option<String>,
    status: Option<String>,
    limit: Option<usize>,
    json: bool,
    all: bool,
    fix: bool,
    global_only: bool,
}
impl Options {
    fn read() -> Result<Self> {
        let mut it = env::args().skip(1).peekable();
        it.next_if(|s| s == "--");
        let named = it.next_if(|s| {
            matches!(
                s.as_str(),
                "add"
                    | "path"
                    | "list"
                    | "search"
                    | "top"
                    | "show"
                    | "resolve"
                    | "bump"
                    | "check"
                    | "tags"
                    | "help"
            )
        });
        let mut o = Options {
            verb: named.clone().unwrap_or_else(|| "add".into()),
            ..Default::default()
        };
        if o.verb == "help" {
            return Ok(o);
        }
        while let Some(a) = it.next() {
            let mut val = || it.next().ok_or_else(|| format!("{a} requires a value"));
            match a.as_str() {
                "--" => {
                    o.terms.extend(it);
                    break;
                }
                "--help" | "-h" => {
                    o.verb = "help".into();
                    break;
                }
                "--json" => o.json = true,
                "--all" => o.all = true,
                "--global-only" => o.global_only = true,
                "--fix" => o.fix = true,
                "--open" | "--resolved" => o.status = Some(a[2..].into()),
                "--any-status" => o.status = Some("any".into()),
                "-a" | "--agent" => o.agent = Some(val()?),
                "-m" | "--model" => o.model = Some(val()?),
                "-b" | "--about" => o.about = Some(val()?),
                "--note" => o.note = Some(val()?),
                "--since" => o.since = Some(val()?),
                "-f" | "--file" => o.files.push(val()?),
                "-t" | "--tag" => o.tags.extend(
                    val()?
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                ),
                "-n" | "--limit" => {
                    let v = val()?;
                    let n = re!(r"^\s*([+-]?[0-9]+)")
                        .captures(&v)
                        .and_then(|c| c[1].parse::<f64>().ok())
                        .filter(|v| *v >= 0.)
                        .ok_or_else(|| format!("invalid {a} value: {v}"))?;
                    o.limit = Some(n as usize)
                }
                _ if a.starts_with('-') => return Err(format!("unknown option: {a}").into()),
                _ => o.terms.push(a),
            }
        }
        // A lone word without `add` is a mistyped command (`papercuts stats`), not a friction report.
        if let (None, "add", [word]) = (&named, o.verb.as_str(), o.terms.as_slice())
            && !word.is_empty()
            && !word.contains(char::is_whitespace)
        {
            return Err(format!("unknown command `{word}` (see `papercuts --help`); `papercuts add {word}` logs the word itself").into());
        }
        Ok(o)
    }
}
fn add(o: &Options, cwd: &Path) -> Result<()> {
    use core::*;
    let mut msg = o.terms.join(" ").trim().to_owned();
    if msg.is_empty() && !io::stdin().is_terminal() {
        io::stdin().read_to_string(&mut msg)?;
        msg = msg.trim().into()
    }
    if msg.is_empty() {
        return Err("provide a message (see `papercuts --help`)".into());
    }
    let mut tags = vec![];
    for t in o.tags.iter().map(|s| tag(s)).filter(|s| !s.is_empty()) {
        if tags.contains(&t) {
            continue;
        }
        if !TAGS.contains(&t.as_str()) {
            let hint = suggest(&t)
                .map(|s| format!(" — did you mean `{s}`?"))
                .unwrap_or_default();
            eprintln!("! non-canonical tag `{t}`{hint} (see `papercuts tags`)")
        }
        tags.push(t)
    }
    let rows = entries()?;
    let subj = o.about.as_deref().map(about);
    // Word overlap first; the decision model only when overlap finds nothing (None = its pick, no score).
    let similar = similar(&rows, &msg, subj.as_deref())
        .map(|(row, score)| (row, Some(score)))
        .or_else(|| same_friction(&rows, &msg, subj.as_deref()).map(|row| (row, None)));
    let mut e = record(o, cwd, &msg, &tags)?;
    if o.json {
        if let Some((row, _)) = similar {
            e["similarTo"] = row["id"].clone()
        }
        println!("{e:#}")
    } else {
        println!("✓ Logged papercut {} → {}", key(&e, "id"), key(&e, "file"));
        if let Some((row, score)) = similar {
            let id = key(row, "id");
            match score {
                Some(score) => println!(
                    "↺ Similar open papercut {id} (×{}, {}% overlap):",
                    hits(row),
                    (score * 100.).round()
                ),
                None => println!(
                    "↺ Similar open papercut {id} (×{}, decision model):",
                    hits(row)
                ),
            }
            let message = one(key(row, "message"));
            println!(
                "  {}",
                String::from_utf16_lossy(&message.encode_utf16().take(160).collect::<Vec<_>>())
            );
            println!("  Same friction? `papercuts bump {id}` counts it instead of duplicating.")
        }
    }
    Ok(())
}
/// The entries that `bump` or `resolve` names. Several are all looked up before the first one changes.
fn targets(o: &Options) -> Result<Vec<String>> {
    if o.terms.is_empty() {
        return Err(format!("{} requires a papercut ID", o.verb).into());
    }
    if o.terms.len() == 1 {
        return Ok(o.terms.clone());
    }
    let rows = core::entries()?;
    let mut ids: Vec<String> = vec![];
    for term in &o.terms {
        let i = core::find(&rows, term).map_err(|e| {
            format!("{e}; nothing changed (`resolve` takes a note with --note \"<text>\")")
        })?;
        let id = core::key(&rows[i], "id");
        if o.verb == "resolve" && rows[i]["status"] == "resolved" {
            return Err(format!("papercut {id} is already resolved; nothing changed").into());
        }
        if !ids.iter().any(|known| known == id) {
            ids.push(id.into())
        }
    }
    Ok(ids)
}
fn run() -> Result<()> {
    let o = Options::read()?;
    if o.verb == "help" {
        print!("{}", include_str!("help.txt"));
        return Ok(());
    }
    let cwd = env::current_dir()?;
    match o.verb.as_str() {
        "add" => add(&o, &cwd)?,
        "path" => println!(
            "{}",
            core::file(&cwd, o.files.last().map(String::as_str)).display()
        ),
        "show" => {
            if o.terms.is_empty() {
                return Err("show requires a papercut ID".into());
            }
            let rows = core::entries()?;
            let mut found = vec![];
            for id in &o.terms {
                found.push(&rows[core::find(&rows, id)?])
            }
            if o.json && found.len() > 1 {
                println!("{:#}", json!(found))
            } else {
                for (i, e) in found.into_iter().enumerate() {
                    if i > 0 {
                        println!()
                    }
                    report::show(&o, e)
                }
            }
        }
        "list" | "search" => {
            if o.verb == "search" && o.terms.is_empty() {
                return Err("search requires at least one term".into());
            }
            report::list(&o, &report::select(&o, &cwd, core::entries()?, false)?)
        }
        "tags" => report::all_tags(&o, &core::entries()?),
        "top" => {
            let dim = o.terms.first().map_or("tag", String::as_str);
            if !matches!(dim, "tag" | "about" | "project" | "agent" | "model") {
                return Err(format!("unknown group: {dim} (tag|about|project|agent|model)").into());
            }
            report::top(&o, &report::select(&o, &cwd, core::entries()?, false)?, dim)
        }
        "bump" | "resolve" => {
            let ids = targets(&o)?;
            let (mut done, mut failed) = (vec![], None);
            for id in &ids {
                match lifecycle::update(id, &o) {
                    Ok(r) => done.push(r),
                    Err(e) => {
                        failed = Some(e);
                        break;
                    }
                }
            }
            if o.json {
                match done.as_slice() {
                    [] => {}
                    [r] if o.terms.len() == 1 => println!("{r:#}"),
                    _ => println!("{:#}", json!(done)),
                }
            } else {
                for r in &done {
                    let e = &r["entry"];
                    let id = core::key(e, "id");
                    if o.verb == "bump" {
                        println!("✓ Bumped {id} to ×{} in the global mirror", core::hits(e))
                    } else {
                        println!("✓ Resolved {id} in the global mirror")
                    }
                    let a = r["annotated"].as_array().unwrap();
                    let m = r["missed"].as_array().unwrap();
                    for p in a {
                        println!("  annotated {}", p.as_str().unwrap())
                    }
                    if let Some(host) = e["host"].as_str() {
                        println!(
                            "  logged on {host}, which sees this after the next sync-peers run"
                        )
                    } else {
                        for p in m {
                            eprintln!(
                                "! {id} not found in {}; pass --file <path> to annotate a moved copy",
                                p.as_str().unwrap()
                            )
                        }
                        if a.is_empty() && m.is_empty() {
                            println!("  no Markdown logs touched (--global-only)")
                        }
                    }
                }
            }
            if let Some(e) = failed {
                return Err(e);
            }
        }
        "check" => {
            let mut rows = core::entries()?;
            // Without --file, only this machine's entries: another machine's logs are not here to check.
            if o.files.is_empty() {
                rows.retain(|e| e["host"].is_null());
                rows = report::select(&o, &cwd, rows, true)?
            }
            let drift = lifecycle::check(&o, &rows)?;
            if o.json {
                println!("{}", serde_json::to_string_pretty(&drift)?)
            } else if drift.is_empty() {
                println!("✓ Markdown copies agree with the global mirror.")
            } else {
                let mut unfixed = 0;
                for row in drift {
                    let id = row["id"].as_str().unwrap_or("------");
                    let file = core::key(&row, "file");
                    if row["kind"] == "status" {
                        let fixed = row["fixed"] == true;
                        let action = if fixed {
                            "fixed"
                        } else if o.fix {
                            "not fixable"
                        } else {
                            "drift"
                        };
                        unfixed += usize::from(!fixed);
                        println!(
                            "{id}  {action}: mirror says {}, Markdown says {}  {file}",
                            core::key(&row, "status"),
                            core::key(&row, "markdownStatus")
                        )
                    } else {
                        println!("{id}  {}  {file}", core::key(&row, "kind"))
                    }
                }
                if unfixed > 0 && !o.fix {
                    println!(
                        "\n{unfixed} status drift(s); rerun with --fix to append the missing bullets."
                    )
                }
            }
        }
        _ => unreachable!(),
    }
    Ok(())
}
fn main() {
    if let Err(e) = run() {
        eprintln!("✗ {e}");
        std::process::exit(1)
    }
}
