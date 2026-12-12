use crate::paths;
use parking_lot::{Mutex, RwLock};
use rusqlite::{params, Connection};
use std::{
    collections::HashMap,
    sync::{LazyLock, OnceLock},
};

static DB: OnceLock<Mutex<Connection>> = OnceLock::new();
/// key -> (count, last_used_ms)
static USAGE: LazyLock<RwLock<HashMap<String, (i64, i64)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA busy_timeout=5000;
         CREATE TABLE IF NOT EXISTS clips(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,
            content TEXT NOT NULL,
            hash TEXT NOT NULL UNIQUE,
            source TEXT,
            created_at INTEGER NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0,
            width INTEGER,
            height INTEGER
         );
         CREATE INDEX IF NOT EXISTS idx_clips_created ON clips(created_at);
         CREATE TABLE IF NOT EXISTS usage(
            key TEXT PRIMARY KEY,
            count INTEGER NOT NULL,
            last INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS snippets(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            keyword TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
         );",
    )
}

pub fn init() -> Result<(), String> {
    let conn = Connection::open(paths::data_dir().join("data.db")).map_err(|e| e.to_string())?;
    ensure_schema(&conn).map_err(|e| e.to_string())?;

    {
        let mut stmt = conn
            .prepare("SELECT key, count, last FROM usage")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| e.to_string())?;
        let mut usage = USAGE.write();
        for (k, c, l) in rows.flatten() {
            usage.insert(k, (c, l));
        }
    }

    let _ = DB.set(Mutex::new(conn));
    Ok(())
}

pub fn with<T>(f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
    let db = DB.get().ok_or("数据库未初始化")?;
    let conn = db.lock();
    f(&conn).map_err(|e| e.to_string())
}

pub fn record_usage(key: &str) {
    let now = paths::now_ms();
    let _ = with(|c| {
        c.execute(
            "INSERT INTO usage(key, count, last) VALUES(?1, 1, ?2)
             ON CONFLICT(key) DO UPDATE SET count = count + 1, last = ?2",
            params![key, now],
        )
    });
    let mut u = USAGE.write();
    let e = u.entry(key.to_string()).or_insert((0, 0));
    e.0 += 1;
    e.1 = now;
}

pub fn usage(key: &str) -> (i64, i64) {
    USAGE.read().get(key).copied().unwrap_or((0, 0))
}

/// Ranking boost derived from launch frequency and recency.
pub fn usage_boost(key: &str) -> i32 {
    let (count, last) = usage(key);
    if count == 0 {
        return 0;
    }
    let mut b = count.min(30) as i32 * 12;
    if paths::now_ms() - last < 86_400_000 {
        b += 60;
    }
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrade_preserves_v01_clips_snippets_and_ranking() -> rusqlite::Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE clips(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
             content TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, source TEXT, created_at INTEGER NOT NULL,
             pinned INTEGER NOT NULL DEFAULT 0, width INTEGER, height INTEGER);
             CREATE TABLE snippets(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
             keyword TEXT NOT NULL DEFAULT '', content TEXT NOT NULL, created_at INTEGER NOT NULL,
             updated_at INTEGER NOT NULL);
             CREATE TABLE usage(key TEXT PRIMARY KEY, count INTEGER NOT NULL, last INTEGER NOT NULL);
             INSERT INTO clips VALUES(42,'text','旧内容','hash',NULL,1,1,NULL,NULL);
             INSERT INTO snippets VALUES(7,'日期',';date','{date}',1,2);
             INSERT INTO usage VALUES('app:test',5,3);",
        )?;
        for _ in 0..2 {
            ensure_schema(&db)?;
            let text = |sql| db.query_row(sql, [], |row| row.get::<_, String>(0));
            assert_eq!(text("SELECT content FROM clips WHERE id=42 AND pinned=1")?, "旧内容");
            assert_eq!(text("SELECT content FROM snippets WHERE keyword=';date'")?, "{date}");
            assert_eq!(text("SELECT key FROM usage WHERE count=5 AND last=3")?, "app:test");
        }
        Ok(())
    }
}
