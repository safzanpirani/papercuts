//! Read-side commands: project scope, filters, ranking, and stable JSON/text views.
use super::*;
use crate::core::{TAGS, about, hits, key, number, tag, tags};
use crate::date::millis;
/// The Git project an entry was logged in. Another system's path, such as `C:\x` on a Mac, stays as it is.
fn project_of(e: &Json) -> &Path {
    let dir = Path::new(key(e, "directory"));
    if dir.is_absolute() { root(dir) } else { dir }
}
pub fn select(o: &Options, cwd: &Path, mut rows: Vec<Json>, any: bool) -> Result<Vec<Json>> {
    let since = o
        .since
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| millis(s).ok_or_else(|| format!("invalid --since date: {s}")))
        .transpose()?;
    let project = root(cwd).to_string_lossy();
    let child = format!("{project}{}", std::path::MAIN_SEPARATOR);
    // A submodule or other repository inside this one is its own project; a linked worktree is not.
    let nested = |e: &Json| {
        let own = project_of(e);
        own != root(cwd)
            && root(cwd).join(".git").exists()
            && !fs::read_to_string(own.join(".git")).is_ok_and(|s| s.contains("/worktrees/"))
    };
    let want = o.status.as_deref().unwrap_or("open");
    let subj = o.about.as_deref().filter(|s| !s.is_empty()).map(about);
    let query = o.terms.iter().map(|s| s.to_lowercase()).collect::<Vec<_>>();
    let wanted = o.tags.iter().map(|t| tag(t)).collect::<Vec<_>>();
    rows.retain(|e| {
        let dir = key(e, "directory");
        if !o.all && (dir != project && !dir.starts_with(&child) || nested(e))
            || !any && want != "any" && e["status"] != want
            || o.agent
                .as_deref()
                .is_some_and(|s| !s.is_empty() && e["agent"] != s)
            || o.model
                .as_deref()
                .is_some_and(|s| !s.is_empty() && e["modelId"] != s)
            || subj.as_ref().is_some_and(|s| e["about"] != *s)
            || since.is_some_and(|cutoff| millis(key(e, "timestamp")).is_some_and(|t| t < cutoff))
        {
            return false;
        }
        if !wanted.is_empty() {
            let own = tags(e).map(tag).collect::<Vec<_>>();
            if !wanted.iter().all(|w| own.contains(w)) {
                return false;
            }
        }
        if o.verb == "search" {
            let hay = [key(e, "message"), e["about"].as_str().unwrap_or("")]
                .into_iter()
                .chain(tags(e))
                .chain([dir])
                .collect::<Vec<_>>()
                .join("\n")
                .to_lowercase();
            if !query.iter().all(|w| hay.contains(w)) {
                return false;
            }
        }
        true
    });
    rows.sort_by(|a, b| collate(key(a, "timestamp"), key(b, "timestamp")));
    Ok(rows)
}
fn bits(e: &Json) -> String {
    e["about"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| format!("about:{s}"))
        .into_iter()
        .chain(tags(e).map(str::to_owned))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}
pub fn show(o: &Options, e: &Json) {
    if o.json {
        println!("{e:#}");
        return;
    }
    println!(
        "{}  {}  {} — {}",
        key(e, "id"),
        key(e, "timestamp"),
        key(e, "agent"),
        key(e, "modelId")
    );
    let hit = if hits(e) > 1. {
        format!("  ×{}", hits(e))
    } else {
        String::new()
    };
    println!(
        "  status:    {}{hit}\n  directory: {}\n  log:       {}",
        key(e, "status"),
        key(e, "directory"),
        key(e, "file")
    );
    if let Some(host) = e["host"].as_str() {
        println!("  machine:   {host}")
    }
    let b = bits(e);
    if !b.is_empty() {
        println!("  tags:      {b}")
    }
    if let Some(t) = e["lastSeen"].as_str().filter(|s| !s.is_empty()) {
        println!("  last seen: {t}")
    }
    if let Some(t) = e["resolvedAt"].as_str().filter(|s| !s.is_empty()) {
        let note = e["resolution"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| format!(" — {s}"))
            .unwrap_or_default();
        println!("  resolved:  {t}{note}")
    }
    println!("\n{}", key(e, "message"));
}
/// A short list for people; JSON is complete unless --limit cuts it. 0 is no limit.
fn row_limit(o: &Options) -> usize {
    o.limit.unwrap_or(if o.json { 0 } else { 20 })
}
pub fn list(o: &Options, rows: &[Json]) {
    let limit = row_limit(o);
    let shown = if limit == 0 {
        rows
    } else {
        &rows[rows.len().saturating_sub(limit)..]
    };
    if o.json {
        println!("{}", serde_json::to_string_pretty(&shown).unwrap());
        return;
    }
    if shown.is_empty() {
        let scope = if o.all {
            ""
        } else {
            " for this project (try --all)"
        };
        let terms = if o.verb == "search" {
            format!(" matching \"{}\"", o.terms.join(" "))
        } else {
            String::new()
        };
        let st = if o.status.as_deref() == Some("resolved") {
            "resolved"
        } else {
            "open"
        };
        println!("No {st} papercuts{terms}{scope}.");
        return;
    }
    for e in shown {
        let b = bits(e);
        print!(
            "{}  {}  {} — {}",
            key(e, "id"),
            key(e, "timestamp"),
            key(e, "agent"),
            key(e, "modelId")
        );
        if !b.is_empty() {
            print!("  [{b}]")
        }
        if hits(e) > 1. {
            print!("  ×{}", hits(e))
        }
        if e["status"] == "resolved" {
            print!("  ✓resolved")
        }
        if let Some(host) = e["host"].as_str() {
            print!("  @{host}")
        }
        println!(
            "\n  {}\n  {}\n",
            key(e, "directory"),
            one(key(e, "message"))
        );
    }
    if rows.len() > shown.len() {
        println!(
            "(showing {} of {}; use --limit 0 for all)",
            shown.len(),
            rows.len()
        )
    }
}
pub fn top(o: &Options, rows: &[Json], dim: &str) {
    use std::collections::HashMap;
    let mut counts: HashMap<String, (usize, f64)> = HashMap::new();
    for e in rows {
        let mut count = |s: String| {
            let v = counts.entry(s).or_default();
            v.0 += 1;
            v.1 += hits(e)
        };
        match dim {
            "tag" => {
                if tags(e).next().is_none() {
                    count("(untagged)".into())
                } else {
                    for t in tags(e) {
                        count(tag(t))
                    }
                }
            }
            "about" => count(e["about"].as_str().unwrap_or("(unset)").into()),
            "project" => count(project_of(e).to_string_lossy().into()),
            "agent" => count(key(e, "agent").into()),
            "model" => count(
                re!(r"\[[^\]]*\]$")
                    .replace(key(e, "modelId"), "")
                    .into_owned(),
            ),
            _ => unreachable!(),
        }
    }
    let mut ranked = counts.into_iter().collect::<Vec<_>>();
    ranked.sort_by(|(a, (_, x)), (b, (_, y))| y.total_cmp(x).then_with(|| collate(a, b)));
    let total = ranked.len();
    let n = row_limit(o);
    if n > 0 {
        ranked.truncate(n)
    }
    if o.json {
        let out = ranked
            .iter()
            .map(|(s, (n, h))| json!({(dim):s,"entries":n,"hits":number(*h)}))
            .collect::<Vec<_>>();
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
        return;
    }
    if ranked.is_empty() {
        println!("No papercuts match.");
        return;
    }
    let width = ranked
        .iter()
        .map(|(s, _)| s.encode_utf16().count())
        .max()
        .unwrap();
    let pad = |s: &str| " ".repeat(width.saturating_sub(s.encode_utf16().count()));
    println!("{dim}{}  entries  hits", pad(dim));
    for (s, (n, h)) in &ranked {
        println!("{s}{}  {n:>7}  {h:>4}", pad(s))
    }
    if total > ranked.len() {
        println!(
            "(showing {} of {total}; use --limit 0 for all)",
            ranked.len()
        )
    }
}
pub fn all_tags(o: &Options, rows: &[Json]) {
    let mut used = json!({});
    for e in rows {
        for t in tags(e).map(tag) {
            used[&t] = json!(used[&t].as_u64().unwrap_or(0) + 1)
        }
    }
    if o.json {
        println!("{:#}", json!({"canonical":TAGS,"used":used}));
        return;
    }
    println!("Canonical tags (reuse these; anything else is a one-off):");
    for t in TAGS {
        let n = used[t].as_u64().unwrap_or(0);
        println!(
            "  {t:<18}{}",
            if n > 0 {
                format!("{n} logged")
            } else {
                String::new()
            }
        )
    }
    let mut other: Vec<_> = used
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .filter(|t| !TAGS.contains(t))
        .collect();
    other.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if !other.is_empty() {
        println!("\nNon-canonical tags in the log: {}", other.join(", "))
    }
}
