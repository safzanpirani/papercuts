//! Markdown sections and lifecycle updates: discover, lock, re-read, publish JSON last.
use super::*;
use crate::core::{entries, global, hits, key, number, subject};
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
    let mut out: Vec<(PathBuf, PathBuf)> = vec![];
    for p in req {
        let canon = store::canonical(p)?;
        if !store::contains_destination(out.iter().map(|(k, _)| k), &canon)? {
            out.push((canon, p.clone()));
        }
    }
    Ok(out)
}
// Keep every other record, including torn lines and JS-only escapes, byte-for-byte.
// A lossy ID probe is used *only* to reject edits to unsupported records.
fn target(path: &Path, prefix: &str) -> Result<(Vec<u8>, std::ops::Range<usize>, Json)> {
    let data = match fs::read(path) {
        Ok(v) => v,
        Err(e) if e.kind() == io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(e.into()),
    };
    let mut hits = vec![];
    let mut at = 0;
    for line in data.split_inclusive(|c| *c == b'\n') {
        let body = line.strip_suffix(b"\n").unwrap_or(line);
        let body = body.strip_suffix(b"\r").unwrap_or(body);
        if let Some(row) = crate::core::decode_record(body) {
            if key(&row, "id").starts_with(prefix) {
                hits.push((at..at + body.len(), row));
            }
        } else if body.contains(&b'\\') {
            let normalized = lossy_surrogates(&String::from_utf8_lossy(body));
            if let Some(row) = crate::core::decode_record(normalized.as_bytes())
                && key(&row, "id").starts_with(prefix)
            {
                return Err(format!(
                    "cannot update papercut {}: unsupported JSON string; mirror unchanged",
                    key(&row, "id")
                )
                .into());
            }
        }
        at += line.len();
    }
    if hits.len() > 1 {
        return Err(format!(
            "ID {prefix} is ambiguous ({})",
            hits.iter()
                .map(|(_, e)| key(e, "id"))
                .collect::<Vec<_>>()
                .join(", ")
        )
        .into());
    }
    let (range, row) = hits
        .pop()
        .ok_or_else(|| format!("no papercut with ID {prefix}"))?;
    Ok((data, range, row))
}
fn lossy_surrogates(s: &str) -> String {
    fn unit(s: &str) -> Option<u16> {
        u16::from_str_radix(s.strip_prefix("\\u")?.get(..4)?, 16).ok()
    }
    let mut rest = s;
    let mut out = String::new();
    while let Some(i) = rest.find('\\') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        if rest.starts_with("\\\\") {
            out.push_str("\\\\");
            rest = &rest[2..];
            continue;
        }
        if let Some(u) = unit(rest)
            && (0xd800..=0xdfff).contains(&u)
        {
            if u < 0xdc00 && unit(&rest[6..]).is_some_and(|v| (0xdc00..=0xdfff).contains(&v)) {
                out.push_str(&rest[..12]);
                rest = &rest[12..];
            } else {
                out.push('�');
                rest = &rest[6..];
            }
        } else {
            out.push('\\');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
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
        let (_, _, snapshot) = target(&mirror, id)?;
        let files = destinations(&get_paths(&snapshot))?;
        let g = store::canonical(&mirror)?;
        if store::contains_destination(files.iter().map(|(p, _)| p), &g)? {
            return Err("global mirror cannot also be a Markdown log".into());
        }
        let mut paths = vec![g];
        paths.extend(files.iter().map(|(p, _)| p.clone()));
        let result = store::with(&paths, || {
            let (mut data, range, mut entry) = target(&mirror, id)?;
            let e = &mut entry;
            let fresh = destinations(&get_paths(e))?;
            for (p, _) in &fresh {
                if !store::contains_destination(files.iter().map(|(q, _)| q), p)? {
                    return Ok(None);
                }
            }
            if fresh.len() != files.len() {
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
            data.splice(range, serde_json::to_vec(e)?);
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
                    store::atomic(&p, annotate(&latest, at, &b))?;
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
