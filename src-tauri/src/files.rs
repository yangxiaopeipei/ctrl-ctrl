//! File search: Everything when available, otherwise a built-in index of configured folders.
use crate::{config, everything, icons};
use base64::Engine;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use std::{
    fs::File,
    io::Read,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        LazyLock,
    },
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
static REBUILDING: AtomicBool = AtomicBool::new(false);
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
        REBUILDING.store(false, Ordering::SeqCst);
        INDEX_STATUS.write().building = false;
    }
}

/// Rebuilds the fallback index only when Everything is disabled or not running.
/// Frees the fallback index memory when Everything is active.
pub fn rebuild_index_if_needed() {
    if config::get().use_everything && everything::is_running() {
        *INDEX.write() = None;
        return;
    }
    rebuild_index();
}

pub fn rebuild_index() {
    // Queue refresh requests instead of dropping a settings change during a scan.
    let _lock = REBUILD_LOCK.lock();
    REBUILDING.store(true, Ordering::SeqCst);
    let _guard = RebuildGuard;

    {
        let mut status = INDEX_STATUS.write();
        status.building = true;
        status.scanned = 0;
        status.error = None;
    }
    let dirs = config::get().file_dirs;
    let mut out = Vec::new();
    let mut first_error = None;
    'outer: for d in &dirs {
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
    let current = config::get();
    let stale = current.file_dirs != dirs || (current.use_everything && everything::is_running());
    let mut status = INDEX_STATUS.write();
    status.scanned = out.len();
    status.error = first_error;
    if !stale {
        *INDEX.write() = Some(out);
        status.generation += 1;
    }
    drop(status);
    if stale && !(current.use_everything && everything::is_running()) {
        std::thread::spawn(rebuild_index);
    }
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
    let cfg = config::get();
    let from_everything = if cfg.use_everything {
        everything::query(&q, 300)
    } else {
        None
    };
    let mut hits = from_everything.unwrap_or_else(|| {
        let terms: Vec<&str> = q.split_whitespace().collect();
        let guard = INDEX.read();
        let Some(index) = guard.as_ref() else {
            drop(guard);
            if !REBUILDING.load(Ordering::SeqCst) {
                std::thread::spawn(rebuild_index);
            }
            return Vec::new();
        };
        index
            .iter()
            .filter(|e| terms.iter().all(|t| e.lname.contains(t)))
            .take(3000)
            .map(|e| (e.path.clone(), e.is_dir))
            .collect()
    });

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
