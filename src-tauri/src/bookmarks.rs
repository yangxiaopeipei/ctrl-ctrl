//! Browser bookmarks indexer (Edge, Chrome, Brave) with pinyin search.
use crate::{
    config, db,
    matcher::{self, Keys},
};
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use serde_json::Value;
use std::{collections::HashSet, path::PathBuf, sync::LazyLock};

#[derive(Serialize, Clone, Debug)]
pub struct BookmarkItem {
    pub title: String,
    pub url: String,
    pub folder: String,
    pub browser: String,
}

struct Entry {
    item: BookmarkItem,
    title_keys: Keys,
    url_lower: String,
}

static BOOKMARKS: LazyLock<RwLock<Vec<Entry>>> = LazyLock::new(|| RwLock::new(Vec::new()));
// Refresh requests can arrive from the periodic worker, reindex, and settings.
static REFRESH_LOCK: Mutex<()> = Mutex::new(());

fn collect_node(
    node: &Value,
    folder: &str,
    browser: &str,
    seen: &mut HashSet<String>,
    out: &mut Vec<Entry>,
) {
    let kind = node["type"].as_str().unwrap_or("");
    if kind == "url" {
        let Some(url) = node["url"].as_str() else {
            return;
        };
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return;
        }
        if !seen.insert(url.to_string()) {
            return;
        }
        let title = node["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(url)
            .trim()
            .to_string();
        let bm = BookmarkItem {
            title: title.clone(),
            url: url.to_string(),
            folder: folder.to_string(),
            browser: browser.to_string(),
        };
        out.push(Entry {
            title_keys: matcher::keys(&title),
            url_lower: url.to_lowercase(),
            item: bm,
        });
    } else if let Some(children) = node["children"].as_array() {
        let name = node["name"].as_str().unwrap_or("");
        let next_folder = if folder.is_empty() {
            name.to_string()
        } else if name.is_empty() {
            folder.to_string()
        } else {
            format!("{folder} / {name}")
        };
        for ch in children {
            collect_node(ch, &next_folder, browser, seen, out);
        }
    }
}

fn scan_browser(user_data: PathBuf, browser: &str, seen: &mut HashSet<String>, out: &mut Vec<Entry>) -> Result<(), String> {
    let rd = match std::fs::read_dir(&user_data) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", user_data.display())),
    };
    let mut profiles = rd.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{}: {e}", user_data.display()))?;
    profiles.sort_by_key(|e| e.file_name());
    for e in profiles {
        let name = e.file_name().to_string_lossy().into_owned();
        if name != "Default" && !name.starts_with("Profile ") {
            continue;
        }
        let bm_path = e.path().join("Bookmarks");
        let raw = match std::fs::read_to_string(&bm_path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("{}: {e}", bm_path.display())),
        };
        let val = serde_json::from_str::<Value>(&raw)
            .map_err(|e| format!("{}: {e}", bm_path.display()))?;
        let roots = val["roots"].as_object()
            .ok_or_else(|| format!("{}: missing bookmark roots", bm_path.display()))?;
        for root in roots.values() {
            collect_node(root, "", browser, seen, out);
        }
    }
    Ok(())
}

pub fn refresh() {
    let _refresh_guard = REFRESH_LOCK.lock();
    // Read configuration after waiting for any earlier build to finish.
    if !config::get().bookmarks_enabled {
        BOOKMARKS.write().clear();
        return;
    }
    let Ok(local) = std::env::var("LOCALAPPDATA") else {
        return;
    };
    let sources = [
        (PathBuf::from(format!(r"{local}\Microsoft\Edge\User Data")), "Edge"),
        (PathBuf::from(format!(r"{local}\Google\Chrome\User Data")), "Chrome"),
        (
            PathBuf::from(format!(r"{local}\BraveSoftware\Brave-Browser\User Data")),
            "Brave",
        ),
    ];
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (dir, name) in sources {
        if let Err(e) = scan_browser(dir, name, &mut seen, &mut out) {
            eprintln!("bookmark refresh failed: {e}");
            if !config::get().bookmarks_enabled {
                BOOKMARKS.write().clear();
            }
            return;
        }
    }
    let mut bookmarks = BOOKMARKS.write();
    if config::get().bookmarks_enabled {
        *bookmarks = out;
    } else {
        bookmarks.clear();
    }
}

pub fn count() -> usize {
    BOOKMARKS.read().len()
}

pub fn search(query: &str, limit: usize) -> Vec<BookmarkItem> {
    if !config::get().bookmarks_enabled {
        return vec![];
    }
    let q = query.trim().to_lowercase();
    let guard = BOOKMARKS.read();
    if q.is_empty() {
        return guard.iter().take(limit).map(|e| e.item.clone()).collect();
    }
    let mut scored: Vec<(i32, &BookmarkItem)> = guard
        .iter()
        .filter_map(|e| {
            let s = matcher::score(&q, &e.title_keys).or_else(|| {
                e.url_lower.contains(&q).then_some(360)
            })?;
            Some((s + db::usage_boost(&format!("bm:{}", e.item.url)), &e.item))
        })
        .collect();
    scored.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    scored.into_iter().take(limit).map(|(_, b)| b.clone()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_profiles_and_reports_invalid_files() {
        let dir = std::env::temp_dir().join(format!(
            "pipe-bookmarks-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let default = dir.join("Default");
        let profile = dir.join("Profile 1");
        std::fs::create_dir_all(&default).unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::write(default.join("Bookmarks"), r#"{"roots":{"bar":{"name":"Bar","children":[{"type":"url","name":"Example","url":"https://example.com"}]}}}"#).unwrap();
        std::fs::write(profile.join("Bookmarks"), r#"{"roots":{"bar":{"children":[{"type":"url","name":"Duplicate","url":"https://example.com"}]}}}"#).unwrap();
        let mut seen = HashSet::new();
        let mut entries = Vec::new();
        scan_browser(dir.clone(), "Test", &mut seen, &mut entries).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].item.title, "Example");
        assert_eq!(entries[0].item.folder, "Bar");

        std::fs::write(profile.join("Bookmarks"), "{").unwrap();
        assert!(scan_browser(dir.clone(), "Test", &mut HashSet::new(), &mut Vec::new()).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
