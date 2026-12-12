//! Reusable text snippets with dynamic placeholders and optional global keyword auto-expansion.
use crate::{
    clipboard, db,
    matcher::{self, Keys},
    paths, window,
};
use parking_lot::RwLock;
use rusqlite::params;
use serde::Serialize;
use std::sync::LazyLock;
use tauri::AppHandle;

#[derive(Serialize, Clone, Debug)]
pub struct Snippet {
    pub id: i64,
    pub name: String,
    pub keyword: String,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
}

struct CachedSnippet {
    item: Snippet,
    name_keys: Keys,
    kw_lower: String,
}

static CACHE: LazyLock<RwLock<Vec<CachedSnippet>>> = LazyLock::new(|| RwLock::new(Vec::new()));

pub fn reload() -> Result<(), String> {
    let rows = db::with(|c| {
        let mut st = c.prepare(
            "SELECT id, name, keyword, content, created_at, updated_at
             FROM snippets ORDER BY updated_at DESC",
        )?;
        let iter = st.query_map([], |r| {
            Ok(Snippet {
                id: r.get(0)?,
                name: r.get(1)?,
                keyword: r.get(2)?,
                content: r.get(3)?,
                created_at: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })?;
        Ok(iter.flatten().collect::<Vec<_>>())
    })?;
    let cached = rows
        .into_iter()
        .map(|item| CachedSnippet {
            name_keys: matcher::keys(&item.name),
            kw_lower: item.keyword.trim().to_lowercase(),
            item,
        })
        .collect();
    *CACHE.write() = cached;
    Ok(())
}

pub fn list(query: &str, limit: usize) -> Vec<Snippet> {
    let q = query.trim().to_lowercase();
    let guard = CACHE.read();
    if q.is_empty() {
        return guard.iter().take(limit).map(|c| c.item.clone()).collect();
    }
    let mut scored: Vec<(i32, &Snippet)> = guard
        .iter()
        .filter_map(|c| {
            let mut best = matcher::score(&q, &c.name_keys);
            if !c.kw_lower.is_empty() {
                if c.kw_lower == q {
                    best = Some(best.unwrap_or(0).max(1100));
                } else if c.kw_lower.starts_with(&q) {
                    best = Some(best.unwrap_or(0).max(920));
                } else if c.kw_lower.contains(&q) {
                    best = Some(best.unwrap_or(0).max(600));
                }
            }
            if best.is_none() && c.item.content.to_lowercase().contains(&q) {
                best = Some(320);
            }
            best.map(|s| (s + db::usage_boost(&format!("snip:{}", c.item.id)), &c.item))
        })
        .collect();
    scored.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    scored.into_iter().take(limit).map(|(_, s)| s.clone()).collect()
}

fn valid_expansion_keyword(keyword: &str) -> bool {
    keyword.is_empty() || ((2..=32).contains(&keyword.len()) && keyword.bytes().all(|b| (0x21..=0x7e).contains(&b)))
}

pub fn save(id: Option<i64>, name: String, keyword: String, content: String) -> Result<Snippet, String> {
    let name = name.trim().to_string();
    let keyword = keyword.trim().to_string();
    if name.is_empty() {
        return Err("片段名称不能为空".into());
    }
    if content.is_empty() {
        return Err("片段内容不能为空".into());
    }
    if name.len() > 512 || content.len() > 256 * 1024 {
        return Err("片段名称或内容过长".into());
    }
    if !valid_expansion_keyword(&keyword) {
        return Err("自动展开缩写必须为 2–32 个可打印 ASCII 字符".into());
    }
    if !keyword.is_empty() {
        let kw_lower = keyword.to_lowercase();
        let dup = CACHE.read().iter().any(|c| {
            c.kw_lower == kw_lower && Some(c.item.id) != id
        });
        if dup {
            return Err(format!("缩写 \"{keyword}\" 已被其他片段占用"));
        }
    }
    let now = paths::now_ms();
    let saved_id = db::with(|c| {
        if let Some(id) = id {
            c.execute(
                "UPDATE snippets SET name = ?1, keyword = ?2, content = ?3, updated_at = ?4 WHERE id = ?5",
                params![name, keyword, content, now, id],
            )?;
            Ok(id)
        } else {
            c.execute(
                "INSERT INTO snippets(name, keyword, content, created_at, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?4)",
                params![name, keyword, content, now],
            )?;
            Ok(c.last_insert_rowid())
        }
    })?;
    reload()?;
    CACHE
        .read()
        .iter()
        .find(|c| c.item.id == saved_id)
        .map(|c| c.item.clone())
        .ok_or_else(|| "保存片段失败".into())
}

pub fn delete(id: i64) -> Result<(), String> {
    db::with(|c| c.execute("DELETE FROM snippets WHERE id = ?1", [id]).map(|_| ()))?;
    reload()
}

/// Checks if `typed` (lowercase ASCII buffer) ends with any snippet's auto-expand keyword.
/// Uses `try_read` so the low-level keyboard hook never blocks on a writer lock.
pub fn match_suffix(typed: &str) -> Option<(usize, String)> {
    let guard = CACHE.try_read()?;
    let mut matched: Option<(usize, &str)> = None;
    for c in guard.iter() {
        let kw = c.kw_lower.as_str();
        if kw.len() < 2 || !kw.is_ascii() {
            continue;
        }
        if typed.ends_with(kw) && matched.is_none_or(|(len, _)| kw.len() > len) {
            matched = Some((kw.len(), c.item.content.as_str()));
        }
    }
    matched.map(|(len, content)| (len, content.to_string()))
}

fn local_now() -> (i32, u32, u32, u32, u32, u32) {
    use windows::Win32::System::SystemInformation::GetLocalTime;
    let st = unsafe { GetLocalTime() };
    (
        st.wYear as i32,
        st.wMonth as u32,
        st.wDay as u32,
        st.wHour as u32,
        st.wMinute as u32,
        st.wSecond as u32,
    )
}

fn pseudo_uuid_v4() -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut b = [0u8; 16];
    for (i, chunk) in b.chunks_mut(8).enumerate() {
        let mut h = DefaultHasher::new();
        paths::now_ms().hash(&mut h);
        std::process::id().hash(&mut h);
        n.hash(&mut h);
        i.hash(&mut h);
        chunk.copy_from_slice(&h.finish().to_le_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

/// Expands dynamic placeholders: {date}, {time}, {datetime}, {timestamp}, {uuid}, {clipboard}.
pub fn expand(template: &str) -> String {
    let mut out = template.to_string();
    if out.contains("{date}") || out.contains("{time}") || out.contains("{datetime}") {
        let (y, mo, d, h, mi, s) = local_now();
        out = out.replace("{date}", &format!("{y:04}-{mo:02}-{d:02}"));
        out = out.replace("{time}", &format!("{h:02}:{mi:02}:{s:02}"));
        out = out.replace("{datetime}", &format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}"));
    }
    if out.contains("{timestamp}") {
        out = out.replace("{timestamp}", &(paths::now_ms() / 1000).to_string());
    }
    while out.contains("{uuid}") {
        out = out.replacen("{uuid}", &pseudo_uuid_v4(), 1);
    }
    if out.contains("{clipboard}") {
        let cb_txt = clipboard::read_text_bounded(256 * 1024).unwrap_or_default();
        out = out.replace("{clipboard}", &cb_txt);
    }
    out
}

pub fn paste(app: &AppHandle, id: i64) -> Result<(), String> {
    let content = CACHE
        .read()
        .iter()
        .find(|c| c.item.id == id)
        .map(|c| c.item.content.clone())
        .ok_or("找不到该文本片段")?;
    db::record_usage(&format!("snip:{id}"));
    let expanded = expand(&content);
    window::paste_to_prev(app, || clipboard::set_text_sequence(&expanded))
}

#[cfg(test)]
mod tests {
    use super::valid_expansion_keyword;

    #[test]
    fn expansion_keywords_fit_keyboard_buffer() {
        assert!(valid_expansion_keyword(""));
        assert!(valid_expansion_keyword(";mail"));
        assert!(valid_expansion_keyword(&"a".repeat(32)));
        assert!(!valid_expansion_keyword("x"));
        assert!(!valid_expansion_keyword(&"a".repeat(33)));
        assert!(!valid_expansion_keyword("a b"));
        assert!(!valid_expansion_keyword(";中文"));
    }
}
