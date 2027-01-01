//! File search: Everything when available, otherwise a built-in index of configured folders.
use crate::{config, everything, icons};
use base64::Engine;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use std::{
    fs::File,
    io::Read,
    path::Path,
    sync::LazyLock,
    time::UNIX_EPOCH,
};
use walkdir::WalkDir;

#[derive(Serialize, Clone)]
pub struct FileHit {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub icon: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct FilePreview {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub modified_ms: Option<i64>,
    pub ext: String,
    /// "dir" | "image" | "text" | "binary"
    pub kind: String,
    pub text: Option<String>,
    pub image: Option<String>,
    pub children: Vec<String>,
    pub child_count: usize,
}

struct Indexed {
    lname: String,
    path: String,
    is_dir: bool,
}

static INDEX: LazyLock<RwLock<Option<Vec<Indexed>>>> = LazyLock::new(|| RwLock::new(None));
static REBUILD_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Default, Serialize)]
pub struct FileIndexStatus {
    pub building: bool,
    pub scanned: usize,
    pub generation: u64,
    pub error: Option<String>,
}
static INDEX_STATUS: LazyLock<RwLock<FileIndexStatus>> = LazyLock::new(|| RwLock::new(FileIndexStatus::default()));

#[tauri::command]
pub fn file_index_status() -> FileIndexStatus {
    INDEX_STATUS.read().clone()
}

const SKIP: &[&str] = &[
    "node_modules",
    "$recycle.bin",
    "appdata",
    "target",
    "__pycache__",
    "bower_components",
];
const MAX_ENTRIES: usize = 300_000;
const MAX_PREVIEW_IMG_BYTES: u64 = 4 * 1024 * 1024;

struct RebuildGuard;
impl Drop for RebuildGuard {
    fn drop(&mut self) {
        INDEX_STATUS.write().building = false;
    }
}

/// Defer the first fallback scan when Everything is running. Once needed, keep
/// the index fresh: window presence does not guarantee a working IPC query.
pub fn rebuild_index_if_needed() {
    refresh_index(configured_dirs, || config::get().use_everything && everything::is_running());
}

fn refresh_index(get_dirs: impl Fn() -> Vec<String>, prefer_everything: impl FnOnce() -> bool) {
    rebuild_index(|has_index| has_index || !prefer_everything(), get_dirs);
}

fn configured_dirs() -> Vec<String> {
    config::get().file_dirs
}

fn rebuild_index(should_build: impl FnOnce(bool) -> bool, get_dirs: impl Fn() -> Vec<String>) {
    // Queue refresh requests instead of dropping a settings change during a scan.
    let _lock = REBUILD_LOCK.lock();
    if !should_build(INDEX.read().is_some()) {
        return;
    }
    let _guard = RebuildGuard;

    loop {
        {
            let mut status = INDEX_STATUS.write();
            status.building = true;
            status.scanned = 0;
            status.error = None;
        }
        let dirs = get_dirs();
        let (out, first_error) = scan_dirs(&dirs);
        if get_dirs() != dirs {
            continue;
        }
        let mut status = INDEX_STATUS.write();
        status.scanned = out.len();
        status.error = first_error;
        *INDEX.write() = Some(out);
        status.generation += 1;
        break;
    }
}

fn scan_dirs(dirs: &[String]) -> (Vec<Indexed>, Option<String>) {
    let mut out = Vec::new();
    let mut first_error = None;
    'outer: for d in dirs {
        let walker = WalkDir::new(d)
            .max_depth(8)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                if e.depth() == 0 {
                    return true;
                }
                let n = e.file_name().to_string_lossy().to_lowercase();
                !(n.starts_with('.') || n.starts_with('~') || SKIP.contains(&n.as_str()))
            });
        for result in walker {
            let e = match result {
                Ok(e) => e,
                Err(err) => { if first_error.is_none() { first_error = Some(err.to_string()); } continue; }
            };
            if e.depth() == 0 {
                continue;
            }
            out.push(Indexed {
                lname: e.file_name().to_string_lossy().to_lowercase(),
                path: e.path().to_string_lossy().into_owned(),
                is_dir: e.file_type().is_dir(),
            });
            if out.len() % 512 == 0 { INDEX_STATUS.write().scanned = out.len(); }
            if out.len() >= MAX_ENTRIES {
                break 'outer;
            }
        }
    }
    (out, first_error)
}

fn file_name(p: &str) -> String {
    Path::new(p)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| p.to_string())
}

pub fn search(query: &str, limit: usize) -> Vec<FileHit> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return vec![];
    }
    let from_everything = if config::get().use_everything {
        everything::query(&q, 300)
    } else {
        None
    };
    let mut hits = search_paths(&q, from_everything, configured_dirs);

    hits.sort_by_cached_key(|(p, _)| {
        let name = file_name(p).to_lowercase();
        let stem = Path::new(&name)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let rank = if name == q || stem == q {
            0
        } else if name.starts_with(&q) {
            1
        } else if name.contains(&q) {
            2
        } else {
            3
        };
        (rank, p.len())
    });
    hits.truncate(limit);
    hits.into_iter()
        .map(|(path, is_dir)| FileHit {
            name: file_name(&path),
            icon: icons::file_icon(&path, is_dir),
            path,
            is_dir,
        })
        .collect()
}

fn search_paths(
    query: &str,
    from_everything: Option<Vec<(String, bool)>>,
    get_dirs: impl Fn() -> Vec<String>,
) -> Vec<(String, bool)> {
    if let Some(hits) = from_everything {
        return hits;
    }

    // Search runs on a blocking worker. Build on the first fallback so the
    // current query gets results even if the UI sees an Everything window.
    if INDEX.read().is_none() {
        rebuild_index(|has_index| !has_index, get_dirs);
    }
    let terms: Vec<_> = query.split_whitespace().collect();
    INDEX
        .read()
        .iter()
        .flatten()
        .filter(|entry| terms.iter().all(|term| entry.lname.contains(term)))
        .take(3000)
        .map(|entry| (entry.path.clone(), entry.is_dir))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_everything_query_builds_and_searches_the_cold_fallback_index() {
        struct TestDir(std::path::PathBuf);
        impl Drop for TestDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "ctrl-file-index-test-{}-{}",
            std::process::id(),
            UNIX_EPOCH.elapsed().unwrap().as_nanos(),
        ));
        std::fs::create_dir(&dir).unwrap();
        let dir = TestDir(dir);
        let file = dir.0.join("Fallback Report.txt");
        std::fs::write(&file, "").unwrap();
        let expected = vec![(file.to_string_lossy().into_owned(), false)];
        let get_dirs = || vec![dir.0.to_string_lossy().into_owned()];

        refresh_index(|| panic!("unexpected startup scan"), || true);
        // A successful IPC reply with no matches must not trigger fallback.
        assert!(search_paths("fallback report", Some(vec![]), || {
            panic!("unexpected scan")
        })
        .is_empty());
        assert!(INDEX.read().is_none());

        // None represents a failed IPC query, including when its window exists.
        assert_eq!(search_paths("fallback report", None, get_dirs), expected);
        assert_eq!(
            search_paths("fallback report", None, || panic!("unexpected rescan")),
            expected,
        );

        let new_file = dir.0.join("Fallback Notes.txt");
        std::fs::write(&new_file, "").unwrap();
        refresh_index(get_dirs, || true);
        assert_eq!(
            search_paths("fallback notes", None, || panic!("index was cleared")),
            vec![(new_file.to_string_lossy().into_owned(), false)],
        );

        *INDEX.write() = None;
        *INDEX_STATUS.write() = FileIndexStatus::default();
    }
}

fn image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn is_text_ext(ext: &str) -> bool {
    matches!(
        ext,
        "txt" | "md" | "markdown" | "json" | "jsonl" | "toml" | "yaml" | "yml" | "xml"
            | "html" | "htm" | "css" | "scss" | "less" | "js" | "mjs" | "cjs" | "jsx"
            | "ts" | "tsx" | "rs" | "py" | "go" | "java" | "c" | "cc" | "cpp" | "h"
            | "hpp" | "cs" | "sh" | "bash" | "zsh" | "ps1" | "bat" | "cmd" | "ini"
            | "cfg" | "conf" | "env" | "log" | "csv" | "tsv" | "sql" | "vue" | "svelte"
            | "php" | "rb" | "swift" | "kt" | "kts" | "gradle" | "lua" | "r" | "tex"
            | "gitignore" | "editorconfig" | "dockerignore" | "lock"
    )
}

pub fn preview(path: &str) -> Result<FilePreview, String> {
    let p = Path::new(path);
    let meta = std::fs::metadata(p).map_err(|e| e.to_string())?;
    let is_dir = meta.is_dir();
    let name = file_name(path);
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);

    if is_dir {
        let mut dirs = Vec::new();
        let mut files = Vec::new();
        let mut count = 0usize;
        if let Ok(rd) = std::fs::read_dir(p) {
            for e in rd.flatten() {
                count += 1;
                if count <= 500 {
                    let n = e.file_name().to_string_lossy().into_owned();
                    if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                        dirs.push(format!("{n}/"));
                    } else {
                        files.push(n);
                    }
                } else {
                    break;
                }
            }
        }
        dirs.sort_by_key(|s| s.to_lowercase());
        files.sort_by_key(|s| s.to_lowercase());
        let mut children = dirs;
        children.extend(files);
        children.truncate(36);
        return Ok(FilePreview {
            path: path.to_string(),
            name,
            is_dir: true,
            size: None,
            modified_ms,
            ext,
            kind: "dir".into(),
            text: None,
            image: None,
            children,
            child_count: count,
        });
    }

    let size = meta.len();
    if let Some(mime) = image_mime(&ext) {
        if size <= MAX_PREVIEW_IMG_BYTES {
            if let Ok(f) = File::open(p) {
                let mut bytes = Vec::with_capacity((size as usize).min(MAX_PREVIEW_IMG_BYTES as usize));
                if f.take(MAX_PREVIEW_IMG_BYTES + 1).read_to_end(&mut bytes).is_ok()
                    && (bytes.len() as u64) <= MAX_PREVIEW_IMG_BYTES
                {
                    let data_url = format!(
                        "data:{mime};base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(&bytes)
                    );
                    return Ok(FilePreview {
                        path: path.to_string(),
                        name,
                        is_dir: false,
                        size: Some(size),
                        modified_ms,
                        ext,
                        kind: "image".into(),
                        text: None,
                        image: Some(data_url),
                        children: vec![],
                        child_count: 0,
                    });
                }
            }
        }
    }

    if is_text_ext(&ext) || size <= 64 * 1024 {
        if let Ok(mut f) = File::open(p) {
            let mut buf = vec![0u8; (size as usize).min(12_000)];
            if let Ok(n) = f.read(&mut buf) {
                buf.truncate(n);
                if !buf.contains(&0) {
                    if let Ok(s) = std::str::from_utf8(&buf) {
                        return Ok(FilePreview {
                            path: path.to_string(),
                            name,
                            is_dir: false,
                            size: Some(size),
                            modified_ms,
                            ext,
                            kind: "text".into(),
                            text: Some(s.to_string()),
                            image: None,
                            children: vec![],
                            child_count: 0,
                        });
                    }
                    // Handle UTF-8 cut at buffer boundary for large text files.
                    if is_text_ext(&ext) {
                        let s = String::from_utf8_lossy(&buf).into_owned();
                        return Ok(FilePreview {
                            path: path.to_string(),
                            name,
                            is_dir: false,
                            size: Some(size),
                            modified_ms,
                            ext,
                            kind: "text".into(),
                            text: Some(s),
                            image: None,
                            children: vec![],
                            child_count: 0,
                        });
                    }
                }
            }
        }
    }

    Ok(FilePreview {
        path: path.to_string(),
        name,
        is_dir: false,
        size: Some(size),
        modified_ms,
        ext,
        kind: "binary".into(),
        text: None,
        image: None,
        children: vec![],
        child_count: 0,
    })
}
