//! Date filters use UTC for ISO date-only forms, local time for offsetless date-times and legacy dates.
use chrono::{DateTime, Days, Duration, Local, NaiveDate, TimeZone};
fn stamp(
    year: i32,
    month: u32,
    day: u32,
    clock: (u32, u32, u32, u32),
    zone: Option<i32>,
) -> Option<i64> {
    let (h, m, s, ms) = clock;
    if !(1..=31).contains(&day) || h > 24 || m >= 60 || s >= 60 || (h == 24 && (m + s + ms != 0)) {
        return None;
    }
    let date = NaiveDate::from_ymd_opt(year, month, 1)?
        .checked_add_days(Days::new(u64::from(day - 1) + u64::from(h == 24)))?;
    let t = date.and_hms_milli_opt(h % 24, m, s, ms)?;
    match zone {
        Some(minutes) => Some(t.and_utc().timestamp_millis() - i64::from(minutes) * 60000),
        None => Local
            .from_local_datetime(&t)
            .earliest()
            .map(|t| t.timestamp_millis())
            .or_else(|| {
                // In a DST gap JavaScript advances by the gap, using the offset before the transition.
                let before = t.checked_sub_signed(Duration::days(1))?;
                let off = Local
                    .from_local_datetime(&before)
                    .earliest()?
                    .offset()
                    .local_minus_utc();
                Some(t.and_utc().timestamp_millis() - i64::from(off) * 1000)
            }),
    }
}
fn offset(s: &str) -> Option<i32> {
    if s.eq_ignore_ascii_case("z") || s.is_empty() {
        return Some(0);
    }
    let neg = s.starts_with('-');
    let n = s.get(1..)?.replace(':', "");
    if !matches!(n.len(), 1 | 2 | 4) {
        return None;
    }
    let v = n.parse::<i32>().ok()?;
    let (h, m) = if n.len() == 4 {
        (v / 100, v % 100)
    } else {
        (v, 0)
    };
    if h >= 24 || m >= 60 {
        return None;
    }
    Some((if neg { -1 } else { 1 }) * (h * 60 + m))
}
fn year(y: u32) -> Option<i32> {
    i32::try_from(match y {
        0..=49 => 2000 + y,
        50..=99 => 1900 + y,
        _ => y,
    })
    .ok()
}
pub fn millis(raw: &str) -> Option<i64> {
    let s = raw;
    if let Ok(date) = DateTime::parse_from_rfc3339(s) {
        if date.timestamp_subsec_nanos() < 1_000_000_000 {
            return Some(date.timestamp_millis());
        }
        return None;
    }
    if let Some(c)=re!(r"(?i)^([0-9]{4}|[+-][0-9]{6})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[t ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(z|[+-][0-9]{2}:?[0-9]{2})?)?$").captures(s){if &c[1]=="-000000"{return None}let num=|i:usize,default:u32|c.get(i).map_or(Some(default),|x|x.as_str().parse().ok());let ms=c.get(7).map_or(0,|m|m.as_str().bytes().take(3).zip([100,10,1]).map(|(b,k)|u32::from(b-b'0')*k).sum());let zone=if let Some(z)=c.get(8){Some(offset(z.as_str())?)}else if c.get(4).is_none(){Some(0)}else{None};return stamp(c[1].parse().ok()?,num(2,1)?,num(3,1)?,(num(4,0)?,num(5,0)?,num(6,0)?,ms),zone)}
    if let Ok(d) = DateTime::parse_from_rfc2822(s) {
        return Some(d.timestamp_millis());
    }
    let clean = re!(r"\s*\([^()]*\)\s*$").replace(s, "");
    let mut s = clean.trim();
    let mut zone = None;
    let mut clock = (0, 0, 0, 0);
    if let Some(c) = re!(
        r"(?i)\s+(?:GMT|UTC)([+-][0-9]{1,2}(?::?[0-9]{2})?)?$|\s+(EST|EDT|CST|CDT|MST|MDT|PST|PDT)$"
    )
    .captures(s)
    {
        zone = Some(if let Some(z) = c.get(2) {
            match z.as_str().to_ascii_uppercase().as_str() {
                "EST" | "CDT" => -300,
                "EDT" => -240,
                "CST" | "MDT" => -360,
                "MST" | "PDT" => -420,
                "PST" => -480,
                _ => return None,
            }
        } else {
            offset(c.get(1).map_or("", |m| m.as_str()))?
        });
        s = s[..c.get(0)?.start()].trim_end()
    } else if let Some(c) =
        re!(r"[0-9]:[0-9]{2}(?::[0-9]{2})?([+-][0-9]{1,2}(?::?[0-9]{2})?)$").captures(s)
    {
        let z = c.get(1)?;
        zone = Some(offset(z.as_str())?);
        s = &s[..z.start()];
    }
    if let Some(c) =
        re!(r"(?i)\s+([0-9]{1,2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?\s*(am|pm)?$")
            .captures(s)
    {
        let mut h = c[1].parse().ok()?;
        if let Some(ap) = c.get(5) {
            if h > 12 {
                return None;
            }
            h = h % 12
                + if ap.as_str().eq_ignore_ascii_case("pm") {
                    12
                } else {
                    0
                }
        }
        clock = (
            h,
            c[2].parse().ok()?,
            c.get(3).map_or(Some(0), |m| m.as_str().parse().ok())?,
            c.get(4).map_or(0, |m| {
                m.as_str()
                    .bytes()
                    .take(3)
                    .zip([100, 10, 1])
                    .map(|(b, k)| u32::from(b - b'0') * k)
                    .sum()
            }),
        );
        s = s[..c.get(0)?.start()].trim_end()
    }
    if let Some(c) = re!(r"^([0-9]+)(?:[/.-]([0-9]+)(?:[/.-]([0-9]+))?)?$").captures(s) {
        let a: u32 = c[1].parse().ok()?;
        let b = c
            .get(2)
            .map(|v| v.as_str().parse::<u32>())
            .transpose()
            .ok()?;
        let z = c
            .get(3)
            .map(|v| v.as_str().parse::<u32>())
            .transpose()
            .ok()?;
        let (y, m, d) = if c[1].len() >= 4 || (a > 31 || a == 0) {
            (year(a)?, b.unwrap_or(1), z.unwrap_or(1))
        } else if (1..=12).contains(&a) {
            (year(z.unwrap_or(2001))?, a, b.unwrap_or(1))
        } else {
            return None;
        };
        return stamp(y, m, d, clock, zone);
    }
    let mut month = None;
    let mut nums = vec![];
    for tok in s
        .split(|c: char| c.is_ascii_whitespace() || ",-/".contains(c))
        .filter(|t| !t.is_empty())
    {
        if tok.bytes().all(|b| b.is_ascii_digit()) {
            nums.push(tok.parse::<u32>().ok()?);
            continue;
        }
        let prefix = tok.get(..3)?.to_ascii_lowercase();
        if let Some(i) = [
            "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
        ]
        .iter()
        .position(|m| *m == prefix)
        {
            if month.replace(i as u32 + 1).is_some() {
                return None;
            }
        } else if !matches!(
            prefix.as_str(),
            "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat"
        ) {
            return None;
        }
    }
    let month = month?;
    let (y, d) = match nums.as_slice() {
        [n] if *n > 31 => (*n, 1),
        [d] => (2001, *d),
        [a, b] if *a > 31 => (*a, *b),
        [d, y] => (*y, *d),
        _ => return None,
    };
    stamp(year(y)?, month, d, clock, zone)
}
