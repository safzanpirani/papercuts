//! Mirror format, text normalization, cross-project routing and entry creation.
use super::*;
use sha1::{Digest, Sha1};
use std::collections::HashSet;
pub const TAGS: [&str; 18] = [
    "broken-link",
    "cleanup",
    "config",
    "deps",
    "docs",
    "dx",
    "flaky-command",
    "misleading-error",
    "missing-tool",
    "noisy-output",
    "remote-ops",
    "security",
    "shell-quoting",
    "slow-command",
    "stale-cache",
    "test-gap",
    "tooling",
    "upstream-bug",
];
pub fn about(s: &str) -> String {
    re!(r"[\s_]+")
        .replace_all(&s.trim().to_lowercase(), "-")
        .into_owned()
}
pub fn tag(s: &str) -> String {
    let s = about(s);
    match s.as_str() {
        "api" => "upstream-bug",
        "auth" | "import-path" | "python-venv" => "config",
        "broken-feature" | "broken-tool" | "cli" | "github-connector" => "tooling",
        "fleet" | "fleet-cli" | "gpu-ops" | "infra" | "remote" | "ssh" | "windows" => "remote-ops",
        "misleading-output" => "misleading-error",
        "noisy" => "noisy-output",
        "observability" | "workflow" => "dx",
        "performance" => "slow-command",
        "shell" => "shell-quoting",
        "testing" | "tests" | "validation" => "test-gap",
        _ => return s,
    }
    .into()
}
pub fn suggest(s: &str) -> Option<&'static str> {
    let grams = |s: &str| {
        s.encode_utf16()
            .collect::<Vec<_>>()
            .windows(2)
            .map(|p| (p[0], p[1]))
            .collect::<HashSet<_>>()
    };
    let a = grams(s);
    let mut best = None;
    let mut high = 0.;
    for t in TAGS {
        let b = grams(t);
        let common = a.intersection(&b).count();
        let score = common as f64 / (a.len() + b.len() - common).max(1) as f64;
        if score >= 0.3 && score > high {
            best = Some(t);
            high = score
        }
    }
    best
}
pub fn id(time: &str, msg: &str) -> String {
    format!(
        "{:x}",
        Sha1::new()
            .chain_update(time)
            .chain_update("\n")
            .chain_update(msg.trim())
            .finalize()
    )[..6]
        .into()
}
pub fn key<'a>(row: &'a Json, k: &str) -> &'a str {
    row[k].as_str().unwrap_or("undefined")
}
pub fn tags(e: &Json) -> impl Iterator<Item = &str> {
    e["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Json::as_str)
}
pub fn hits(e: &Json) -> f64 {
    e["occurrences"].as_f64().unwrap_or(1.)
}
pub fn number(v: f64) -> Json {
    if v.fract() == 0. && v >= 0. && v < u64::MAX as f64 {
        json!(v as u64)
    } else {
        json!(v)
    }
}
pub fn global() -> Option<PathBuf> {
    match identity::get("PAPERCUTS_GLOBAL_FILE") {
        Some(s) if matches!(s.to_lowercase().as_str(), "0" | "off" | "none") => None,
        Some(s) => Some(absolute(Path::new(&s))),
        None => Some(home().join(".papercuts/global.jsonl")),
    }
}
pub fn decode_record(line: &[u8]) -> Option<Json> {
    let mut row: Json = serde_json::from_slice(line).ok()?;
    let (t, m) = (row["timestamp"].as_str()?, row["message"].as_str()?);
    if row["id"].is_null() {
        row["id"] = json!(id(t, m))
    }
    if !row["tags"].is_array() {
        row["tags"] = json!([])
    }
    if row["status"] != "resolved" {
        row["status"] = json!("open")
    }
    if row["occurrences"].as_f64().is_none_or(|n| n <= 0.) {
        row["occurrences"] = json!(1)
    }
    Some(row)
}
pub fn entries() -> Result<Vec<Json>> {
    let Some(p) = global() else { return Ok(vec![]) };
    let contents = store::read(&p)?.unwrap_or_default();
    Ok(contents
        .lines()
        .filter_map(|l| decode_record(l.as_bytes()))
        .collect())
}
pub fn find(rows: &[Json], prefix: &str) -> Result<usize> {
    let mut found = rows
        .iter()
        .enumerate()
        .filter(|(_, e)| key(e, "id").starts_with(prefix));
    let Some((i, first)) = found.next() else {
        return Err(format!("no papercut with ID {prefix}").into());
    };
    if let Some((_, second)) = found.next() {
        let mut ids = vec![key(first, "id"), key(second, "id")];
        ids.extend(found.map(|(_, e)| key(e, "id")));
        return Err(format!("ID {prefix} is ambiguous ({})", ids.join(", ")).into());
    }
    Ok(i)
}
pub fn file(cwd: &Path, override_: Option<&str>) -> PathBuf {
    override_
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_owned())
        .or_else(|| identity::get("PAPERCUTS_FILE"))
        .map_or_else(
            || root(cwd).join("PAPERCUTS.md"),
            |s| absolute(&cwd.join(s)),
        )
}
pub fn subject(e: &Json) -> Option<PathBuf> {
    let s = e["about"].as_str().filter(|s| !s.is_empty())?;
    let map: Json =
        serde_json::from_slice(&fs::read(home().join(".papercuts/subjects.json")).ok()?).ok()?;
    let p = map[s].as_str()?.trim();
    (!p.is_empty()).then(|| absolute(Path::new(p)).join("PAPERCUTS.md"))
}
fn format_entry(e: &Json) -> String {
    let code = |s: &str| format!("`{}`", s.replace('`', "\\`"));
    let mut bullets = format!("- **Directory:** {}", code(key(e, "directory")));
    if let Some(a) = e["about"].as_str().filter(|s| !s.is_empty()) {
        bullets += &format!("\n- **About:** {}", code(a))
    }
    let ts = tags(e).map(code).collect::<Vec<_>>();
    if !ts.is_empty() {
        bullets += &format!("\n- **Tags:** {}", ts.join(", "))
    }
    let msg = re!(r"(?m)^(\s{0,3})#").replace_all(key(e, "message").trim(), "${1}\\#");
    format!(
        "## {} · {} — {} — {}\n\n{bullets}\n\n{msg}\n\n",
        key(e, "id"),
        key(e, "timestamp"),
        one(key(e, "agent")),
        one(key(e, "modelId"))
    )
}
fn words(s: &str) -> HashSet<String> {
    const STOP: &str = "a an the and or but so then than that this these those it its is was were be been being of in on at to for from with while during after before because when where which what why how i we my our not no did does do done had has have as by if into out up down over under again only just also very can could would should still even";
    static STOPWORDS: std::sync::LazyLock<HashSet<&str>> =
        std::sync::LazyLock::new(|| STOP.split_whitespace().collect());
    s.to_lowercase()
        .split(|c: char| !(c.is_ascii_alphanumeric() || "._/-".contains(c)))
        .filter(|w| w.len() > 2 && !STOPWORDS.contains(w))
        .map(str::to_owned)
        .collect()
}
pub fn similar<'a>(rows: &'a [Json], msg: &str, subj: Option<&str>) -> Option<(&'a Json, f64)> {
    let a = words(msg);
    let mut best = None;
    let mut high = 0.;
    for e in rows.iter().filter(|e| e["status"] == "open") {
        let b = words(key(e, "message"));
        let shared = a.intersection(&b).count();
        if shared < 4 {
            continue;
        }
        let mut score = shared as f64 / a.len().min(b.len()) as f64;
        if subj.is_some_and(|s| !s.is_empty() && e["about"] == s) {
            score = (score * 1.2).min(1.)
        }
        if score >= 0.5 && score > high {
            best = Some((e, score));
            high = score
        }
    }
    best
}
pub fn record(o: &Options, cwd: &Path, msg: &str, taglist: &[String]) -> Result<Json> {
    let file = file(cwd, o.files.last().map(String::as_str));
    let time = now();
    let mut e = json!({"id":id(&time,msg),"timestamp":time,"agent":identity::agent(o.agent.as_deref()),"modelId":identity::model(o.model.as_deref(),cwd)?,"directory":cwd});
    if let Some(a) = o.about.as_deref().map(about).filter(|s| !s.is_empty()) {
        e["about"] = json!(a)
    }
    e["message"] = json!(msg);
    e["tags"] = json!(taglist);
    e["status"] = json!("open");
    e["occurrences"] = json!(1);
    e["file"] = json!(file);
    let text = format_entry(&e);
    let primary = store::canonical(&file)?;
    let sub = subject(&e).map(|p| store::canonical(&p)).transpose()?;
    let mirror = global().map(|p| store::canonical(&p)).transpose()?;
    let mut paths = vec![primary.clone()];
    paths.extend(sub.iter().chain(mirror.iter()).cloned());
    store::with(&paths, || {
        let write_sub = match &sub {
            Some(p) if !store::same_destination(p, &primary)? => Some(p),
            _ => None,
        };
        let write_mirror = match &mirror {
            Some(p)
                if !store::same_destination(p, &primary)?
                    && !store::contains_destination(sub.iter(), p)? =>
            {
                Some(p)
            }
            _ => None,
        };
        store::append(&primary, &text, true)?;
        let s = write_sub.map_or(Ok(()), |p| store::append(p, &text, true));
        let g = write_mirror.map_or(Ok(()), |p| store::append(p, &format!("{e}\n"), false));
        s.and(g)
    })?;
    Ok(e)
}
