//! Filesystem protocol shared with the Bun writer. Acquire canonical destinations in UTF-16 order.
use super::{Result, absolute};
use std::{
    ffi::OsString,
    fs::{self, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
fn suffix(p: &Path, s: &str) -> PathBuf {
    let mut name = OsString::from(p);
    name.push(s);
    PathBuf::from(name)
}
fn token() -> String {
    use std::hash::{BuildHasher, Hasher, RandomState};
    let random = || RandomState::new().build_hasher().finish();
    let a = random();
    let b = random();
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        a >> 32,
        (a >> 16) & 65535,
        a & 65535,
        b >> 48,
        b & 0xffffffffffff
    )
}
pub fn canonical(p: &Path) -> io::Result<PathBuf> {
    #[cfg(windows)]
    {
        return canonical_windows(p, 0);
    }
    #[cfg(not(windows))]
    match p.canonicalize() {
        Ok(p) => Ok(normal(p)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let parent = p.parent().ok_or(e)?;
            Ok(canonical(parent)?.join(
                p.file_name()
                    .ok_or_else(|| io::Error::other("empty path"))?,
            ))
        }
        Err(e) => Err(e),
    }
}
// A file handle can already point into NTFS $Extend/$Deleted after another writer
// replaced the named log. Resolve the parent directory and the actual symlinks only.
#[cfg(windows)]
fn canonical_windows(p: &Path, depth: u8) -> io::Result<PathBuf> {
    let parent = p.parent();
    match fs::symlink_metadata(p) {
        Ok(m) if m.file_type().is_symlink() => {
            if depth >= 40 {
                return Err(io::Error::other("too many symbolic links"));
            }
            let to = normal(fs::read_link(p)?);
            canonical_windows(&parent.unwrap_or(p).join(to), depth + 1)
        }
        Ok(m) if m.is_dir() => p.canonicalize().map(normal),
        Ok(_) => Ok(canonical_windows(
            parent.ok_or_else(|| io::Error::other("missing parent"))?,
            depth,
        )?
        .join(p.file_name().unwrap())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            Ok(canonical_windows(parent.ok_or(e)?, depth)?.join(
                p.file_name()
                    .ok_or_else(|| io::Error::other("missing name"))?,
            ))
        }
        Err(e) => Err(e),
    }
}
#[cfg(windows)]
fn normal(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(s) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{s}"));
    }
    s.strip_prefix(r"\\?\").map(PathBuf::from).unwrap_or(p)
}
#[cfg(not(windows))]
fn normal(p: PathBuf) -> PathBuf {
    p
}
#[cfg(unix)]
fn dead(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    pid <= i32::MAX as u32
        && unsafe { kill(pid as i32, 0) } < 0
        && io::Error::last_os_error().raw_os_error() == Some(3)
}
#[cfg(windows)]
fn dead(pid: u32) -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
        fn WaitForSingleObject(handle: *mut std::ffi::c_void, ms: u32) -> u32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }
    unsafe {
        let handle = OpenProcess(0x100000, 0, pid);
        if handle.is_null() {
            return io::Error::last_os_error().raw_os_error() == Some(87);
        }
        let done = WaitForSingleObject(handle, 0) == 0;
        CloseHandle(handle);
        done
    }
}
struct Lock {
    dir: PathBuf,
    marker: String,
}
impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(self.dir.join(&self.marker));
        let _ = fs::remove_dir(&self.dir);
    }
}
fn recover(dir: &Path) -> io::Result<()> {
    let children = match fs::read_dir(dir) {
        Ok(c) => c,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    for ent in children {
        let ent = ent?;
        let s = ent.file_name();
        let s = s.to_string_lossy();
        let Some((pid, id)) = s.strip_prefix("owner-").and_then(|s| s.split_once('-')) else {
            continue;
        };
        if !pid.starts_with('0')
            && id.len() == 36
            && id
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f' | b'-'))
            && pid.parse().ok().is_some_and(dead)
        {
            match fs::remove_dir(ent.path()) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
    }
    Ok(())
}
fn lock(p: &Path) -> Result<Lock> {
    let dir = suffix(p, ".lock");
    fs::create_dir_all(dir.parent().unwrap())?;
    let t = token();
    let temp = suffix(&dir, &format!(".tmp-{t}"));
    fs::create_dir(&temp)?;
    let mut owned = Lock {
        dir: temp,
        marker: format!("owner-{}-{t}", std::process::id()),
    };
    fs::create_dir(owned.dir.join(&owned.marker))?;
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        match fs::rename(&owned.dir, &dir) {
            Ok(()) => {
                owned.dir = dir;
                return Ok(owned);
            }
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::AlreadyExists | io::ErrorKind::DirectoryNotEmpty
                ) || (cfg!(windows) && e.kind() == io::ErrorKind::PermissionDenied) =>
            {
                if Instant::now() >= until {
                    return Err(
                        format!("timed out waiting for papercuts lock: {}", dir.display()).into(),
                    );
                }
                #[cfg(windows)]
                if e.kind() == io::ErrorKind::PermissionDenied {
                    match fs::metadata(&dir) {
                        Ok(m) if m.is_dir() => {}
                        Err(m)
                            if matches!(
                                m.kind(),
                                io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                            ) =>
                        {
                            thread::sleep(Duration::from_millis(15));
                            continue;
                        }
                        _ => return Err(format!("cannot acquire {}: {e}", dir.display()).into()),
                    }
                }
                if let Err(e) = recover(&dir) {
                    // Windows marks a directory delete-pending before it disappears; readdir and stat may both deny access during that window.
                    if !(cfg!(windows) && e.kind() == io::ErrorKind::PermissionDenied) {
                        return Err(format!("recovering {}: {e}", dir.display()).into());
                    }
                }
                #[cfg(windows)]
                {
                    if let Err(e) = fs::remove_dir(&dir)
                        && !matches!(
                            e.kind(),
                            io::ErrorKind::NotFound
                                | io::ErrorKind::DirectoryNotEmpty
                                | io::ErrorKind::AlreadyExists
                                | io::ErrorKind::PermissionDenied
                        )
                    {
                        return Err(e.into());
                    }
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(e) => return Err(e.into()),
        }
    }
}
// Match the Bun writer's UTF-16 sort and Windows case-insensitive identity,
// without changing the spelling used to open the original destination.
fn lock_key(p: &Path) -> Vec<u16> {
    #[cfg(windows)]
    {
        p.to_string_lossy().to_lowercase().encode_utf16().collect()
    }
    #[cfg(not(windows))]
    {
        p.to_string_lossy().encode_utf16().collect()
    }
}
pub fn same_destination(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        lock_key(a) == lock_key(b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}
pub fn with<T>(paths: &[PathBuf], f: impl FnOnce() -> Result<T>) -> Result<T> {
    let mut paths = paths
        .iter()
        .map(|p| canonical(&absolute(p)).map(|p| (lock_key(&p), p)))
        .collect::<io::Result<Vec<_>>>()?;
    paths.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    paths.dedup_by(|a, b| a.0 == b.0);
    let _held = paths
        .iter()
        .map(|(_, p)| lock(p))
        .collect::<Result<Vec<_>>>()?;
    f()
}
pub fn atomic(p: &Path, data: impl AsRef<[u8]>) -> Result<()> {
    let p = canonical(p)?;
    let mode = match fs::metadata(&p) {
        Ok(m) => Some(m.permissions()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    fs::create_dir_all(p.parent().unwrap())?;
    let tmp = suffix(&p, &format!(".tmp-{}", token()));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    if let Some(m) = &mode {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        opts.mode(m.mode() & 0o777);
    }
    let mut file = opts.open(&tmp)?;
    let ret = (|| -> io::Result<()> {
        if let Some(m) = mode {
            file.set_permissions(m)?
        }
        file.write_all(data.as_ref())?;
        drop(file);
        fs::rename(&tmp, &p)
    })();
    if ret.is_err() {
        let _ = fs::remove_file(tmp);
    }
    Ok(ret?)
}
pub fn read(p: &Path) -> io::Result<Option<String>> {
    match fs::read(p) {
        Ok(v) => Ok(Some(String::from_utf8_lossy(&v).into_owned())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}
pub fn append(p: &Path, text: &str, markdown: bool) -> Result<()> {
    fs::create_dir_all(p.parent().unwrap())?;
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .read(!markdown)
        .open(p)?;
    if !markdown && f.metadata()?.len() != 0 {
        let mut last = [0];
        f.seek(SeekFrom::End(-1))?;
        f.read_exact(&mut last)?;
        if last[0] != b'\n' {
            f.write_all(b"\n")?;
        }
    }
    if markdown && f.metadata()?.len() == 0 {
        f.write_all(b"# PAPERCUTS\n\nSmall, non-blocking frictions encountered by agents while working. Review this file periodically and sand them down.\n\n")?;
    }
    f.write_all(text.as_bytes())?;
    Ok(())
}
