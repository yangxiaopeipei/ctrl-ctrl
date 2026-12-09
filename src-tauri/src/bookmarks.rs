//! Browser bookmarks indexer (Edge, Chrome, Brave) with pinyin search.
use crate::{
    config, db,
    matcher::{self, Keys},
};
use parking_lot::RwLock;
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

fn scan_browser(user_data: PathBuf, browser: &str, seen: &mut HashSet<String>, out: &mut Vec<Entry>) {
    let Ok(rd) = std::fs::read_dir(&user_data) else {
        return;
    };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name != "Default" && !name.starts_with("Profile ") {
            continue;
        }
        let bm_path = e.path().join("Bookmarks");
        let Ok(raw) = std::fs::read_to_string(&bm_path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if let Some(roots) = val["roots"].as_object() {
            for (_k, root) in roots {
                collect_node(root, "", browser, seen, out);
            }
        }
    }
}

pub fn refresh() {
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
        scan_browser(dir, name, &mut seen, &mut out);
    }
    *BOOKMARKS.write() = out;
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
    scored.sort_by(|a, b| b.0.cmp(&a.0));
    scored.into_iter().take(limit).map(|(_, b)| b.clone()).collect()
}
