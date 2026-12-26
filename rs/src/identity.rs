//! Runtime and model attribution, including exact IDs from local session records.
use super::{Result, collate, home, root};
use std::{
    env, fs,
    io::{self, BufRead, BufReader},
    path::{Path, PathBuf},
};
pub fn get(k: &str) -> Option<String> {
    env::var(k)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().into())
}
pub fn agent(explicit: Option<&str>) -> String {
    explicit
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| get("PAPERCUTS_AGENT"))
        .unwrap_or_else(|| runtime().into())
}
fn runtime() -> &'static str {
    for (s, keys) in [
        ("codex", &["CODEX_THREAD_ID", "CODEX_CI"][..]),
        ("claude-code", &["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]),
        ("cursor", &["CURSOR_TRACE_ID", "CURSOR_AGENT"]),
        ("factory-droid", &["FACTORY_AGENT", "DROID_SESSION_ID"]),
        ("pi", &["PI_AGENT", "PI_SESSION_ID"]),
        ("opencode", &["OPENCODE_SESSION_ID"]),
        ("gemini-cli", &["GEMINI_CLI"]),
    ] {
        if keys
            .iter()
            .any(|k| env::var(k).is_ok_and(|v| !v.is_empty()))
        {
            return s;
        }
    }
    "unknown-agent"
}
fn paths(p: &Path) -> Vec<PathBuf> {
    let mut v = fs::read_dir(p)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .collect::<Vec<_>>();
    v.sort_by(|a, b| b.cmp(a));
    v
}
fn last(p: &Path, codex: bool) -> io::Result<Option<String>> {
    let file = fs::File::open(p)?;
    let mut result = None;
    let mut r = BufReader::new(file);
    let mut buf = Vec::new();
    while r.read_until(b'\n', &mut buf)? > 0 {
        let marker = if codex {
            "\"type\":\"turn_context\""
        } else {
            "\"model\":"
        };
        if buf.windows(marker.len()).any(|s| s == marker.as_bytes())
            && let Ok(v) = serde_json::from_slice::<serde_json::Value>(&buf)
            && let Some(s) = v
                .pointer(if codex {
                    "/payload/model"
                } else {
                    "/message/model"
                })
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty() && (codex || *s != "<synthetic>"))
        {
            result = Some(s.trim().into())
        }
        buf.clear()
    }
    Ok(result)
}
pub fn model(explicit: Option<&str>, cwd: &Path) -> Result<String> {
    if let Some(s) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(s.into());
    }
    if let Some(s) = get("PAPERCUTS_MODEL_ID") {
        return Ok(s);
    }
    let variables = [
        ("CODEX_MODEL", "codex"),
        ("CLAUDE_CODE_MODEL", "claude-code"),
        ("ANTHROPIC_MODEL", "claude-code"),
        ("CURSOR_MODEL", "cursor"),
        ("OPENCODE_MODEL", "opencode"),
        ("GEMINI_MODEL", "gemini-cli"),
    ];
    // An agent with a variable of its own does not run the model that another agent's variable names.
    let runtime = runtime();
    let owns = variables.iter().any(|(_, agent)| *agent == runtime);
    for (k, agent) in variables {
        if (agent == runtime || !owns)
            && let Some(s) = get(k)
        {
            return Ok(s);
        }
    }
    if let Some(id) = get("CODEX_THREAD_ID") {
        let sessions = get("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home().join(".codex"))
            .join("sessions");
        let suffix = format!("{id}.jsonl");
        for year in paths(&sessions) {
            for month in paths(&year) {
                for day in paths(&month) {
                    for f in paths(&day) {
                        let s = f.file_name().unwrap().to_string_lossy();
                        if s.starts_with("rollout-")
                            && s.ends_with(&suffix)
                            && let Some(m) = last(&f, true)?
                        {
                            return Ok(m);
                        }
                    }
                }
            }
        }
    }
    if get("CLAUDECODE").is_some() || get("CLAUDE_CODE_ENTRYPOINT").is_some() {
        let projects = get("CLAUDE_CONFIG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home().join(".claude"))
            .join("projects");
        let mut candidates = vec![cwd];
        let git = root(cwd);
        if git != cwd {
            candidates.push(git)
        }
        let mut files = vec![];
        for p in candidates {
            let slug: String = p
                .to_string_lossy()
                .encode_utf16()
                .map(|u| {
                    if u < 128 && (u as u8).is_ascii_alphanumeric() {
                        u as u8 as char
                    } else {
                        '-'
                    }
                })
                .collect();
            for f in paths(&projects.join(slug))
                .into_iter()
                .filter(|f| f.extension().is_some_and(|x| x == "jsonl"))
            {
                match f.metadata() {
                    Ok(m) => files.push((m.modified()?, f)),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
            }
        }
        files.sort_by(|(a, p), (b, q)| {
            b.cmp(a)
                .then_with(|| collate(&p.to_string_lossy(), &q.to_string_lossy()))
        });
        for (_, p) in files {
            match last(&p, false) {
                Ok(Some(s)) => return Ok(s),
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            }
        }
    }
    Ok("unknown-model".into())
}
