use std::{
    path::PathBuf,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

static DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init(p: PathBuf) {
    let _ = std::fs::create_dir_all(&p);
    let _ = DIR.set(p);
}

pub fn data_dir() -> PathBuf {
    DIR.get()
        .cloned()
        .unwrap_or_else(|| std::env::temp_dir().join("ctrl-ctrl"))
}

/// A sub directory of the data dir (created on demand).
pub fn sub(name: &str) -> PathBuf {
    let p = data_dir().join(name);
    let _ = std::fs::create_dir_all(&p);
    p
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
