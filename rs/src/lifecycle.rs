//! Markdown sections and lifecycle updates: discover, lock, re-read, publish JSON last.
use super::*;
use crate::core::{entries, find, global, hits, key, number, subject};
use std::collections::HashMap;
fn names(e: &Json) -> Vec<PathBuf> {
    let mut p = vec![];
    if let Some(s) = e["file"].as_str().filter(|s| !s.is_empty()) {
        p.push(absolute(Path::new(s)))
    }
    if let Some(s) = subject(e)
        && !p.contains(&s)
    {
        p.push(s)
    }
    p
}
fn section(s: &str, e: &Json) -> Option<(usize, &'static str)> {
    let id = format!("## {} ", key(e, "id"));
    let old = format!("## {} — ", key(e, "timestamp"));
    let locate = |prefix: &str| {
        let mut at = 0;
        for l in s.split('\n') {
            at += l.len() + 1;
            if l.starts_with(prefix) {
                return Some(at);
            }
        }
        None
    };
    let mut pos = locate(&id).or_else(|| locate(&old))?;
    let mut started = false;
    let mut state = "open";
    for l in s.get(pos..).unwrap_or("").split('\n') {
        if l.starts_with("- **") {
            started = true;
            if l.starts_with("- **Resolved:**") {
                state = "resolved"
            } else if l.starts_with("- **Hit again:**") {
                state = "open"
            }
        } else if started {
            break;
        } else if l.starts_with("## ") {
            return None;
        }
        pos += l.len() + 1
    }
    Some((pos, state))
}
fn annotate(s: &str, at: usize, bullet: &str) -> String {
    if at > s.len() {
        format!("{s}\n{bullet}")
    } else {
        format!("{}{bullet}\n{}", &s[..at], &s[at..])
    }
}
fn bullet(e: &Json) -> Option<String> {
    if e["status"] == "resolved" {
        let t = e["resolvedAt"].as_str().filter(|s| !s.is_empty())?;
        let note = e["resolution"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| format!(" — {}", one(s)))
            .unwrap_or_default();
        Some(format!("- **Resolved:** {t}{note}"))
    } else {
        let t = e["lastSeen"].as_str().filter(|s| !s.is_empty())?;
        Some(format!("- **Hit again:** {t} ({} total)", hits(e)))
    }
}
fn destinations(req: &[PathBuf]) -> Result<Vec<(PathBuf, PathBuf)>> {
    let mut out = vec![];
    for p in req {
        let canon = store::canonical(p)?;
        if !out.iter().any(|(k, _)| k == &canon) {
            out.push((canon, p.clone()));
        }
    }
    Ok(out)
}
pub fn update(id: &str, o: &Options) -> Result<Json> {
    if o.global_only && !o.files.is_empty() {
        return Err("--global-only and --file cannot be combined".into());
    }
    let mirror = global().ok_or("global mirror is disabled; nothing to update")?;
    let get_paths = |e: &Json| {
        if o.global_only || !o.files.is_empty() {
            o.files.iter().map(|p| absolute(Path::new(p))).collect()
        } else {
            names(e)
        }
    };
    let time = now();
    loop {
        let snap = entries()?;
        let files = destinations(&get_paths(&snap[find(&snap, id)?]))?;
        let g = store::canonical(&mirror)?;
        if files.iter().any(|(p, _)| p == &g) {
            return Err("global mirror cannot also be a Markdown log".into());
        }
        let mut paths = vec![g];
        paths.extend(files.iter().map(|(p, _)| p.clone()));
        let result = store::with(&paths, || {
            let mut rows = entries()?;
            let i = find(&rows, id)?;
            let e = &mut rows[i];
            let fresh = destinations(&get_paths(e))?;
            if fresh.len() != files.len()
                || fresh
                    .iter()
                    .any(|(p, _)| !files.iter().any(|(q, _)| p == q))
            {
                return Ok(None);
            }
            if o.verb == "resolve" {
                if e["status"] == "resolved" {
                    return Err(format!("papercut {} is already resolved", key(e, "id")).into());
                }
                e["status"] = json!("resolved");
                e["resolvedAt"] = json!(time);
                if let Some(note) = &o.note {
                    e["resolution"] = json!(note.trim())
                } else {
                    e.as_object_mut().unwrap().shift_remove("resolution");
                }
            } else {
                e["occurrences"] = number(hits(e) + 1.);
                e["lastSeen"] = json!(time);
                e["status"] = json!("open");
                for k in ["resolvedAt", "resolution"] {
                    e.as_object_mut().unwrap().shift_remove(k);
                }
            }
            let b = bullet(e).unwrap();
            let (mut annotated, mut missed, mut changes) = (vec![], vec![], vec![]);
            for (p, reported) in &files {
                if let Some(before) = store::read(p)?
                    && let Some((at, _)) = section(&before, e)
                {
                    let after = annotate(&before, at, &b);
                    changes.push((p, before, after));
                    annotated.push(reported)
                } else {
                    missed.push(reported)
                }
            }
            let result = json!({"entry":e,"annotated":annotated,"missed":missed});
            let mut data = String::new();
            use std::fmt::Write;
            for r in &rows {
                writeln!(data, "{r}")?
            }
            let mut published = 0;
            let write = (|| -> Result<()> {
                for (p, _, after) in &changes {
                    store::atomic(p, after)?;
                    published += 1
                }
                store::atomic(&mirror, &data)
            })();
            if let Err(err) = write {
                let mut rollback_failed = false;
                for (p, before, _) in changes[..published].iter().rev() {
                    rollback_failed |= store::atomic(p, before).is_err()
                }
                if rollback_failed {
                    return Err("papercut update and Markdown rollback failed".into());
                }
                return Err(err);
            }
            Ok(Some(result))
        })?;
        if let Some(r) = result {
            return Ok(r);
        }
    }
}
pub fn check(o: &Options, rows: &[Json]) -> Result<Vec<Json>> {
    let mut cache: HashMap<PathBuf, Option<String>> = HashMap::new();
    let mut pairs = vec![];
    let mut drift = vec![];
    if o.files.is_empty() {
        for e in rows {
            for p in names(e) {
                pairs.push((p, e));
            }
        }
    } else {
        for f in &o.files {
            let p = absolute(Path::new(f));
            if cache.contains_key(&p) {
                continue;
            }
            let s = store::read(&p).ok().flatten();
            if let Some(text) = &s {
                for e in rows {
                    if section(text, e).is_some() {
                        pairs.push((p.clone(), e));
                    }
                }
            } else {
                drift.push(json!({"file":p,"kind":"missing-file"}))
            }
            cache.insert(p, s);
        }
    }
    for (p, e) in pairs {
        let content = cache
            .entry(p.clone())
            .or_insert_with(|| store::read(&p).ok().flatten());
        let status = content
            .as_deref()
            .and_then(|s| section(s, e))
            .map(|(_, st)| st);
        let kind = if content.is_none() {
            "missing-file"
        } else if status.is_none() {
            "missing-entry"
        } else if status == e["status"].as_str() {
            continue;
        } else {
            "status"
        };
        let mut item = json!({"file":p,"kind":kind});
        let mut current_status = e["status"].clone();
        if let Some(s) = status {
            item["markdownStatus"] = json!(s);
            if o.fix {
                let mirror = global();
                let mut paths = vec![p.clone()];
                paths.extend(mirror.iter().cloned());
                let fixed = store::with(&paths, || {
                    let fresh;
                    let current = if mirror.is_some() {
                        fresh = entries()?;
                        let Some(c) = fresh.iter().find(|row| row["id"] == e["id"]) else {
                            return Ok(false);
                        };
                        c
                    } else {
                        e
                    };
                    let Some(latest) = store::read(&p)? else {
                        return Ok(false);
                    };
                    let Some((at, st)) = section(&latest, current) else {
                        return Ok(false);
                    };
                    current_status = current["status"].clone();
                    if current_status == st {
                        return Ok(true);
                    }
                    let Some(b) = bullet(current) else {
                        return Ok(false);
                    };
                    store::atomic(&p, &annotate(&latest, at, &b))?;
                    Ok(true)
                })?;
                if fixed {
                    item["fixed"] = json!(true);
                    cache.remove(&p);
                }
            }
        }
        item["id"] = e["id"].clone();
        item["status"] = current_status;
        drift.push(item)
    }
    Ok(drift)
}
