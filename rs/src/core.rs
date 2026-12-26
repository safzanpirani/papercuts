//! Mirror format, text normalization, cross-project routing and entry creation.
use super::*;
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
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
/// Every papercut this machine knows: its own log merged with the copies of other machines' logs. Only
/// this machine writes its log, so two machines never write one file; see `merge_rows` for how they agree.
pub fn entries() -> Result<Vec<Json>> {
    let Some(p) = global() else { return Ok(vec![]) };
    let mut rows = decode_log(&store::read(&p)?.unwrap_or_default());
    rows.extend(peers(&p));
    Ok(merge(rows))
}
fn decode_log(text: &str) -> Vec<Json> {
    text.lines()
        .filter_map(|l| decode_record(l.as_bytes()))
        .collect()
}
/// Other machines' logs, copied to `peers/<machine>.jsonl` beside the global log by scripts/sync-peers.
/// A copy that cannot be read is left out: another machine's log never stops a command here.
pub fn peers(global: &Path) -> Vec<Json> {
    let dir = global.with_file_name("peers");
    let mut machines = fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .filter_map(|f| f.ok()?.file_name().into_string().ok())
        .filter_map(|name| name.strip_suffix(".jsonl").map(str::to_owned))
        .filter(|name| !name.is_empty() && !name.starts_with('.'))
        .collect::<Vec<_>>();
    machines.sort();
    let mut rows = vec![];
    for machine in machines {
        let text = store::read(&dir.join(format!("{machine}.jsonl")));
        for mut row in decode_log(&text.ok().flatten().unwrap_or_default()) {
            if row["host"].is_null() {
                row["host"] = json!(machine)
            }
            rows.push(row)
        }
    }
    rows
}
pub fn entry_key(e: &Json) -> [&str; 3] {
    [key(e, "id"), key(e, "timestamp"), key(e, "message")]
}
/// One entry per papercut, in order of first appearance. A colliding short ID alone does not join two.
pub fn merge(rows: Vec<Json>) -> Vec<Json> {
    let mut at = HashMap::new();
    let mut groups: Vec<Vec<Json>> = vec![];
    for row in rows {
        let i = *at
            .entry(entry_key(&row).map(str::to_owned))
            .or_insert(groups.len());
        if i == groups.len() {
            groups.push(vec![])
        }
        groups[i].push(row)
    }
    groups.into_iter().map(merge_rows).collect()
}
/// The state several machines' rows of one papercut add up to, whatever order they arrive in. A row counts
/// the first hit plus the bumps made on its machine. A resolution on any machine closes the papercut; only
/// a bump after it reopens it.
fn merge_rows(mut rows: Vec<Json>) -> Json {
    if rows.len() == 1 {
        return rows.remove(0);
    }
    let text = |e: &Json, k: &str| e[k].as_str().unwrap_or("").to_owned();
    let total = rows.iter().fold(1., |n, e| n + hits(e) - 1.);
    let seen = rows.iter().map(|e| text(e, "lastSeen")).max().unwrap();
    let closed = rows
        .iter()
        .filter(|e| e["status"] == "resolved")
        .map(|e| (text(e, "resolvedAt"), text(e, "resolution")))
        // Break ties by note in JavaScript string order, independent of the reader's machine.
        .max_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.encode_utf16().cmp(b.1.encode_utf16()))
        })
        .filter(|(at, _)| at.is_empty() || seen <= *at);
    let mut merged = rows.swap_remove(0);
    for k in ["resolvedAt", "resolution"] {
        merged.as_object_mut().unwrap().shift_remove(k);
    }
    merged["occurrences"] = number(total);
    if !seen.is_empty() {
        merged["lastSeen"] = json!(seen)
    }
    merged["status"] = json!(if closed.is_some() { "resolved" } else { "open" });
    if let Some((at, note)) = closed {
        for (k, v) in [("resolvedAt", at), ("resolution", note)] {
            if !v.is_empty() {
                merged[k] = json!(v)
            }
        }
    }
    merged
}
/// The mirror holds what this machine logged. A PAPERCUTS.md synced from another
/// machine can hold more, so an ID found only there is named with its line.
pub fn missing(prefix: &str) -> String {
    let missing = format!("no papercut with ID {prefix}");
    let found = env::current_dir().ok().and_then(|cwd| {
        let file = file(&cwd, None);
        let text = String::from_utf8_lossy(&fs::read(&file).ok()?).into_owned();
        let line = text
            .split('\n')
            .position(|l| re!(r"^## [0-9a-f]{6} · ").is_match(l) && l[3..].starts_with(prefix))?;
        Some((file, line + 1))
    });
    match found {
        Some((file, line)) => format!(
            "{missing} in this machine's mirror; it is only in {}:{line} (logged on another machine, or before this mirror began)",
            file.display()
        ),
        None => missing,
    }
}
pub fn find(rows: &[Json], prefix: &str) -> Result<usize> {
    let mut found = rows
        .iter()
        .enumerate()
        .filter(|(_, e)| key(e, "id").starts_with(prefix));
    let Some((i, first)) = found.next() else {
        return Err(missing(prefix).into());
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
    // `about` is normalized; the keys are as someone typed them.
    let p = match &map[s] {
        Json::Null => map.as_object()?.iter().find(|(k, _)| about(k) == s)?.1,
        p => p,
    };
    let p = p.as_str()?.trim();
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
/// Candidates the decision model chooses among: open entries sharing a word or the subject, best first.
const DECIDE_CANDIDATES: usize = 24;
/// Above this P(none) the model saw no open papercut reporting the same friction. Calibrated 2026-12-16
/// on ampere's 92 open entries: rewordings of six entries 0.006-0.028, six new frictions (four naming a
/// tool that has an open entry) 0.98-0.99.
const DECIDE_NONE_BELOW: f64 = 0.5;
const DECIDE_URL: &str = "https://generativelanguage.googleapis.com/v1beta/decisions";
/// The open entry Gemini Decision 2 judges to report the same friction, for the rewordings word overlap
/// misses. Keys: one free Gemini key per line in PAPERCUTS_DECIDE_KEYS (default ~/.config/see/key); none,
/// PAPERCUTS_DECIDE=0, a failure or a slow answer (8 s) all mean no answer. curl carries the request, the
/// keys going through its config on stdin, never argv. Only this machine's own entries go to Google; other
/// machines' logs are matched by word overlap alone.
pub fn same_friction<'a>(rows: &'a [Json], msg: &str, subj: Option<&str>) -> Option<&'a Json> {
    if identity::get("PAPERCUTS_DECIDE").as_deref() == Some("0") {
        return None;
    }
    let path = identity::get("PAPERCUTS_DECIDE_KEYS")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".config/see/key"));
    let text = fs::read_to_string(path).ok()?;
    let keys = text.lines().map(str::trim).filter(|k| !k.is_empty());
    let a = words(msg);
    let subj = subj.filter(|s| !s.is_empty());
    let mut scored: Vec<(usize, &Json)> = rows
        .iter()
        .filter(|e| e["status"] == "open" && e["host"].is_null())
        .map(|e| {
            let shared = a.intersection(&words(key(e, "message"))).count();
            (
                shared
                    + if subj.is_some_and(|s| e["about"] == s) {
                        3
                    } else {
                        0
                    },
                e,
            )
        })
        .filter(|(s, _)| *s > 0)
        .collect();
    scored.sort_by_key(|x| std::cmp::Reverse(x.0));
    scored.truncate(DECIDE_CANDIDATES);
    if scored.is_empty() {
        return None;
    }
    let clip = |s: &str, n: usize| s.chars().take(n).collect::<String>();
    let mut criteria = serde_json::Map::new();
    for (i, (_, e)) in scored.iter().enumerate() {
        let about = e["about"].as_str().filter(|s| !s.is_empty()).unwrap_or("-");
        criteria.insert(
            format!("p{i}"),
            json!(format!("[{about}] {}", clip(key(e, "message"), 300))),
        );
    }
    criteria.insert(
        "none".into(),
        json!("None of these reports the same friction"),
    );
    let input =
        json!({"new": {"about": subj.unwrap_or(""), "message": clip(msg, 600)}}).to_string();
    let body = json!({"model": "gemini-decision-2", "input": input, "questions": {"same": {"type": "choice",
        "instructions": "`new` is a friction an agent just logged. Pick the open papercut that reports the same friction: the same tool or workflow failing in the same way, even in other words. Pick none when no open papercut reports this same failure; a different failure of the same tool is none.",
        "criteria": criteria}}})
    .to_string();
    let quote = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let started = std::time::Instant::now();
    for k in keys {
        let left = 8. - started.elapsed().as_secs_f64();
        if left < 0.001 {
            return None;
        }
        let config = format!(
            "header = \"x-goog-api-key: {}\"\nheader = \"Content-Type: application/json\"\ndata-binary = \"{}\"\n",
            quote(k),
            quote(&body)
        );
        let mut child = std::process::Command::new("curl")
            .args([
                "-q",
                "-sS",
                "--max-time",
                &format!("{left:.3}"),
                "-K",
                "-",
                "-w",
                "\n%{http_code}",
                DECIDE_URL,
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .ok()?;
        std::io::Write::write_all(&mut child.stdin.take()?, config.as_bytes()).ok()?;
        let out = child.wait_with_output().ok()?;
        if !out.status.success() {
            return None;
        }
        let out = String::from_utf8_lossy(&out.stdout);
        let (reply, code) = out.rsplit_once('\n')?;
        match code {
            "200" => {}
            "403" | "429" => continue,
            _ => return None,
        }
        let body = serde_json::from_str::<Json>(reply).ok()?;
        let answer = &body["answers"]["same"];
        let none = answer["probabilities"]["none"].as_f64()?;
        let pick = answer["choice"]
            .as_str()?
            .strip_prefix('p')?
            .parse::<usize>()
            .ok()?;
        return (0.0..DECIDE_NONE_BELOW)
            .contains(&none)
            .then(|| scored.get(pick).map(|(_, e)| *e))
            .flatten();
    }
    None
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
