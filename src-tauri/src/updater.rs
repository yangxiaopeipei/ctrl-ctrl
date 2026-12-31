//! Self-contained GitHub Releases updater with SHA-256 verification.
//!
//! Supports both NSIS installer upgrades (downloads verified setup exe and launches
//! it with `/P /UPDATE /R` for passive in-place overwrite upgrade + auto-relaunch)
//! and portable upgrades (downloads verified portable zip, extracts `CtrlCtrl.exe`,
//! atomically swaps the running binary via Windows rename-in-place, and relaunches).

use crate::{config, exit, http, paths, tray};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        LazyLock,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const REPO_PREFIX: &str = "https://github.com/yangxiaopeipei/ctrl-ctrl";
const LATEST_RELEASE_API: &str = "https://api.github.com/repos/yangxiaopeipei/ctrl-ctrl/releases/latest";
const RELEASES_PAGE: &str = "https://github.com/yangxiaopeipei/ctrl-ctrl/releases";
const DOWNLOAD_URL_PREFIX: &str = "https://github.com/yangxiaopeipei/ctrl-ctrl/releases/download/";

const MAX_RELEASE_JSON_BYTES: usize = 512 * 1024;
const MAX_CHECKSUM_BYTES: usize = 64 * 1024;
const MAX_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;
const MAX_EXTRACTED_EXE_BYTES: u64 = 256 * 1024 * 1024;
const AUTO_CHECK_INITIAL_DELAY_SECS: u64 = 15;
const AUTO_CHECK_INTERVAL_SECS: u64 = 12 * 60 * 60;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallKind {
    Nsis,
    Portable,
}

impl InstallKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Nsis => "nsis",
            Self::Portable => "portable",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateInfo {
    pub version: String,
    pub tag: String,
    pub release_url: String,
    pub published_at: Option<String>,
    pub notes: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<u64>,
    pub checksums_url: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Verifying,
    Installing,
    Error,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UpdateState {
    pub current_version: String,
    pub install_kind: String,
    pub phase: UpdatePhase,
    pub update: Option<UpdateInfo>,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub last_checked_ms: Option<i64>,
    pub error: Option<String>,
}

static STATE: LazyLock<RwLock<UpdateState>> = LazyLock::new(|| {
    RwLock::new(UpdateState {
        current_version: CURRENT_VERSION.to_string(),
        install_kind: detect_install_kind().as_str().to_string(),
        phase: UpdatePhase::Idle,
        update: None,
        downloaded: 0,
        total: None,
        last_checked_ms: None,
        error: None,
    })
});

static CHECK_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static DOWNLOAD_GEN: AtomicU64 = AtomicU64::new(0);
static DOWNLOAD_ACTIVE: AtomicBool = AtomicBool::new(false);

pub fn detect_install_kind() -> InstallKind {
    let Ok(exe) = std::env::current_exe() else {
        return InstallKind::Portable;
    };
    detect_install_kind_for_exe(&exe)
}

fn detect_install_kind_for_exe(exe: &Path) -> InstallKind {
    if let Some(dir) = exe.parent() {
        if dir.join("uninstall.exe").is_file() || dir.join("Uninstall.exe").is_file() {
            return InstallKind::Nsis;
        }
    }
    InstallKind::Portable
}

/// Runs at the very start of `main()` before `tauri-plugin-single-instance` initializes.
/// If launched with `--wait-pid <pid>` after a portable self-swap, waits for the previous
/// instance to exit cleanly so the single-instance lock is released, then deletes `.old`.
pub fn wait_for_previous_instance() {
    let mut args = std::env::args().skip(1);
    let mut wait_pid: Option<u32> = None;
    while let Some(arg) = args.next() {
        if arg == "--wait-pid" {
            if let Some(raw) = args.next() {
                if let Ok(pid) = raw.parse::<u32>() {
                    if pid != 0 && pid != std::process::id() {
                        wait_pid = Some(pid);
                    }
                }
            }
            break;
        }
    }
    let Some(pid) = wait_pid else {
        return;
    };
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        if let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            let _ = WaitForSingleObject(handle, 10_000);
            let _ = CloseHandle(handle);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let old = backup_exe_path(&exe);
        let _ = std::fs::remove_file(&old);
    }
}

fn backup_exe_path(exe: &Path) -> PathBuf {
    let mut os = exe.as_os_str().to_os_string();
    os.push(".old");
    PathBuf::from(os)
}

fn staged_exe_path(exe: &Path) -> PathBuf {
    let mut os = exe.as_os_str().to_os_string();
    os.push(".new");
    PathBuf::from(os)
}

/// Cleans up leftover `.old` / `.new` binaries and stale partial downloads on startup.
pub fn cleanup_after_update() {
    if let Ok(exe) = std::env::current_exe() {
        let old = backup_exe_path(&exe);
        if old.exists() && std::fs::remove_file(&old).is_err() {
            // The previous process might still be releasing its file handle; retry once shortly.
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                let _ = std::fs::remove_file(&old);
            });
        }
        let staged = staged_exe_path(&exe);
        if staged.exists() {
            let _ = std::fs::remove_file(&staged);
        }
    }

    let dir = paths::data_dir().join("updates");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let is_part = name.ends_with(".part") || name.ends_with(".tmp");
        let is_old = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > Duration::from_secs(3 * 24 * 60 * 60));
        if is_part || is_old {
            let _ = std::fs::remove_file(&path);
        }
    }
}

pub fn get_state() -> UpdateState {
    STATE.read().clone()
}

pub fn sync_tray(app: &AppHandle) {
    let state = STATE.read().clone();
    let skipped = config::get().skipped_update_version;
    let label = match (&state.phase, &state.update) {
        (UpdatePhase::Available, Some(info)) if info.version != skipped => {
            format!("发现新版本 v{}", info.version)
        }
        (UpdatePhase::Downloading, Some(info)) => format!("正在下载 v{}…", info.version),
        (UpdatePhase::Verifying, _) => "正在校验更新…".to_string(),
        (UpdatePhase::Installing, _) => "正在安装更新…".to_string(),
        _ => "检查更新".to_string(),
    };
    tray::set_update_label(&label);
    let _ = app.emit("update-state", &state);
}

fn set_state(app: &AppHandle, mutate: impl FnOnce(&mut UpdateState)) -> UpdateState {
    let snapshot = {
        let mut guard = STATE.write();
        mutate(&mut guard);
        guard.clone()
    };
    sync_tray(app);
    snapshot
}

/// Spawns a background loop that checks GitHub Releases periodically when `auto_check_updates` is enabled.
pub fn start_auto_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(AUTO_CHECK_INITIAL_DELAY_SECS)).await;
        loop {
            if config::get().auto_check_updates && !DOWNLOAD_ACTIVE.load(Ordering::SeqCst) {
                let _ = check_for_updates_impl(&app, true).await;
            }
            tokio::time::sleep(Duration::from_secs(AUTO_CHECK_INTERVAL_SECS)).await;
        }
    });
}

/// Triggers a manual check from non-async contexts such as the tray menu.
pub fn spawn_manual_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let _ = check_for_updates_impl(&app, false).await;
    });
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<PreId>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum PreId {
    Num(u64),
    Alpha(String),
}

impl Ord for PreId {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (PreId::Num(a), PreId::Num(b)) => a.cmp(b),
            (PreId::Num(_), PreId::Alpha(_)) => std::cmp::Ordering::Less,
            (PreId::Alpha(_), PreId::Num(_)) => std::cmp::Ordering::Greater,
            (PreId::Alpha(a), PreId::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreId {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => std::cmp::Ordering::Equal,
                (true, false) => std::cmp::Ordering::Greater,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_semver(raw: &str) -> Option<SemVer> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let no_build = stripped.split('+').next().unwrap_or("");
    let (core, pre_str) = match no_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (no_build, None),
    };
    let mut parts = core.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next()?.parse().ok()?;
    let patch: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let mut pre = Vec::new();
    if let Some(p) = pre_str {
        if p.is_empty() {
            return None;
        }
        for id in p.split('.') {
            if id.is_empty() {
                return None;
            }
            if id.chars().all(|c| c.is_ascii_digit()) {
                pre.push(PreId::Num(id.parse().ok()?));
            } else {
                pre.push(PreId::Alpha(id.to_string()));
            }
        }
    }
    Some(SemVer {
        major,
        minor,
        patch,
        pre,
    })
}

pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver(current), parse_semver(candidate)) {
        (Some(cur), Some(next)) => next > cur,
        _ => false,
    }
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    size: Option<u64>,
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    html_url: Option<String>,
    published_at: Option<String>,
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

fn is_trusted_release_url(url: &str) -> bool {
    url.starts_with(REPO_PREFIX)
}

fn is_trusted_download_url(url: &str) -> bool {
    url.starts_with(DOWNLOAD_URL_PREFIX)
}

fn clean_release_notes(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Strip the boilerplate download footer added by release.yml if present.
    let cut = trimmed
        .find("\n---\n")
        .or_else(|| trimmed.find("\r\n---\r\n"))
        .or_else(|| trimmed.find("### 下载说明"));
    let section = match cut {
        Some(idx) => trimmed[..idx].trim(),
        None => trimmed,
    };
    let section = section
        .strip_prefix("### 更新内容 / What's Changed")
        .map(str::trim)
        .unwrap_or(section);
    section.to_string()
}

fn parse_github_release(raw_json: &str, install_kind: InstallKind) -> Result<Option<UpdateInfo>, String> {
    let release: GhRelease =
        serde_json::from_str(raw_json).map_err(|_| "无法解析 GitHub Release 信息".to_string())?;
    if release.draft {
        return Ok(None);
    }
    let tag = release.tag_name.trim().to_string();
    let Some(parsed) = parse_semver(&tag) else {
        return Err(format!("无法识别发行版本号: {tag}"));
    };
    let version = if parsed.pre.is_empty() {
        format!("{}.{}.{}", parsed.major, parsed.minor, parsed.patch)
    } else {
        tag.strip_prefix('v')
            .or_else(|| tag.strip_prefix('V'))
            .unwrap_or(&tag)
            .to_string()
    };

    let release_url = release
        .html_url
        .filter(|u| is_trusted_release_url(u))
        .unwrap_or_else(|| RELEASES_PAGE.to_string());

    let expected_name = match install_kind {
        InstallKind::Nsis => format!("CtrlCtrl_{version}_x64-setup.exe"),
        InstallKind::Portable => format!("CtrlCtrl_{version}_x64-portable.zip"),
    };
    let fallback_suffix = match install_kind {
        InstallKind::Nsis => "-setup.exe",
        InstallKind::Portable => "-portable.zip",
    };

    let picked_asset = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(&expected_name) && is_trusted_download_url(&a.browser_download_url))
        .or_else(|| {
            release.assets.iter().find(|a| {
                a.name.to_ascii_lowercase().ends_with(fallback_suffix)
                    && is_trusted_download_url(&a.browser_download_url)
            })
        });

    let checksums_url = release
        .assets
        .iter()
        .find(|a| {
            a.name.eq_ignore_ascii_case("SHA256SUMS.txt")
                && is_trusted_download_url(&a.browser_download_url)
        })
        .map(|a| a.browser_download_url.clone());

    Ok(Some(UpdateInfo {
        version,
        tag,
        release_url,
        published_at: release.published_at,
        notes: clean_release_notes(release.body.as_deref().unwrap_or("")),
        asset_name: picked_asset.map(|a| a.name.clone()),
        asset_url: picked_asset.map(|a| a.browser_download_url.clone()),
        asset_size: picked_asset.and_then(|a| a.size),
        checksums_url,
    }))
}

/// Parses `SHA256SUMS.txt` (`<64-hex>  <filename>`) and finds the expected lowercase hex digest.
fn parse_sha256_for_file(contents: &str, target_name: &str) -> Option<String> {
    let cleaned = contents.strip_prefix('\u{feff}').unwrap_or(contents);
    for raw_line in cleaned.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(2, |c: char| c.is_ascii_whitespace());
        let hash = parts.next()?.trim();
        let rest = parts.next()?.trim();
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let filename = rest
            .strip_prefix('*')
            .unwrap_or(rest)
            .trim()
            .trim_start_matches("./")
            .trim_start_matches(".\\");
        if filename.eq_ignore_ascii_case(target_name) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn build_download_client() -> Result<reqwest::Client, String> {
    let proxy = config::proxy();
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("重定向次数过多")
        } else if attempt.url().scheme() != "https" {
            attempt.error("拒绝非 HTTPS 下载重定向")
        } else {
            attempt.follow()
        }
    });
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(600))
        .user_agent(http::USER_AGENT)
        .redirect(policy);
    if !proxy.is_empty() {
        builder = builder.proxy(reqwest::Proxy::all(&proxy).map_err(|_| "代理地址无效".to_string())?);
    }
    builder.build().map_err(|e| format!("无法创建下载客户端: {e}"))
}

async fn check_for_updates_impl(app: &AppHandle, silent: bool) -> Result<UpdateState, String> {
    if DOWNLOAD_ACTIVE.load(Ordering::SeqCst) {
        return Ok(get_state());
    }
    if CHECK_IN_FLIGHT.swap(true, Ordering::SeqCst) {
        return Ok(get_state());
    }
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            CHECK_IN_FLIGHT.store(false, Ordering::SeqCst);
        }
    }
    let _guard = Guard;

    let prev = get_state();
    if !silent {
        set_state(app, |s| {
            s.phase = UpdatePhase::Checking;
            s.error = None;
        });
    }

    let result: Result<Option<UpdateInfo>, String> = async {
        let client = http::client(true, 15, http::USER_AGENT)?;
        let resp = client
            .get(LATEST_RELEASE_API)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .await
            .map_err(|e| format!("无法连接 GitHub，请检查网络或代理设置 ({e})"))?;

        let status = resp.status();
        if status.as_u16() == 404 {
            return Ok(None);
        }
        if status.as_u16() == 403 || status.as_u16() == 429 {
            return Err("GitHub API 请求频率受限，请稍后再试或直接访问 Releases 页面".into());
        }
        if !status.is_success() {
            return Err(format!("GitHub 返回异常状态 ({})", status.as_u16()));
        }

        let body = http::read_text_limited(resp, MAX_RELEASE_JSON_BYTES).await?;
        let install_kind = detect_install_kind();
        parse_github_release(&body, install_kind)
    }
    .await;

    let now_ms = paths::now_ms();
    match result {
        Ok(Some(info)) if is_newer_version(CURRENT_VERSION, &info.version) => {
            let state = set_state(app, |s| {
                s.phase = UpdatePhase::Available;
                s.update = Some(info);
                s.downloaded = 0;
                s.total = None;
                s.last_checked_ms = Some(now_ms);
                s.error = None;
            });
            Ok(state)
        }
        Ok(_) => {
            let state = set_state(app, |s| {
                s.phase = UpdatePhase::UpToDate;
                s.update = None;
                s.downloaded = 0;
                s.total = None;
                s.last_checked_ms = Some(now_ms);
                s.error = None;
            });
            Ok(state)
        }
        Err(err) => {
            if silent {
                // Keep prior state quiet during background checks.
                let _ = prev;
                Ok(get_state())
            } else {
                set_state(app, |s| {
                    s.phase = UpdatePhase::Error;
                    s.last_checked_ms = Some(now_ms);
                    s.error = Some(err.clone());
                });
                Err(err)
            }
        }
    }
}

/// Extracts `CtrlCtrl.exe` from a standard ZIP archive (Store or Deflate) with CRC-32 & size checks.
fn extract_exe_from_zip(zip_bytes: &[u8]) -> Result<Vec<u8>, String> {
    if zip_bytes.len() < 22 {
        return Err("便携版压缩包无效（文件过短）".into());
    }
    // Locate End of Central Directory (EOCD) scanning backward within max comment window (65535 + 22).
    let search_start = zip_bytes.len().saturating_sub(65_557);
    let mut eocd_pos = None;
    for pos in (search_start..=zip_bytes.len() - 22).rev() {
        if zip_bytes[pos..pos + 4] == [0x50, 0x4b, 0x05, 0x06] {
            let comment_len = u16::from_le_bytes([zip_bytes[pos + 20], zip_bytes[pos + 21]]) as usize;
            if pos + 22 + comment_len == zip_bytes.len() {
                eocd_pos = Some(pos);
                break;
            }
        }
    }
    let eocd = eocd_pos.ok_or_else(|| "便携版压缩包损坏（缺少 ZIP 目录）".to_string())?;
    let total_entries = u16::from_le_bytes([zip_bytes[eocd + 10], zip_bytes[eocd + 11]]) as usize;
    let cd_size = u32::from_le_bytes(zip_bytes[eocd + 12..eocd + 16].try_into().unwrap()) as usize;
    let cd_offset = u32::from_le_bytes(zip_bytes[eocd + 16..eocd + 20].try_into().unwrap()) as usize;
    let cd_end = cd_offset
        .checked_add(cd_size)
        .filter(|&end| end <= eocd)
        .ok_or_else(|| "便携版压缩包目录范围无效".to_string())?;

    let mut cursor = cd_offset;
    for _ in 0..total_entries {
        if cursor + 46 > cd_end || zip_bytes[cursor..cursor + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err("便携版压缩包目录头损坏".into());
        }
        let method = u16::from_le_bytes([zip_bytes[cursor + 10], zip_bytes[cursor + 11]]);
        let expected_crc = u32::from_le_bytes(zip_bytes[cursor + 16..cursor + 20].try_into().unwrap());
        let comp_size = u32::from_le_bytes(zip_bytes[cursor + 20..cursor + 24].try_into().unwrap()) as usize;
        let uncomp_size = u32::from_le_bytes(zip_bytes[cursor + 24..cursor + 28].try_into().unwrap()) as u64;
        let name_len = u16::from_le_bytes([zip_bytes[cursor + 28], zip_bytes[cursor + 29]]) as usize;
        let extra_len = u16::from_le_bytes([zip_bytes[cursor + 30], zip_bytes[cursor + 31]]) as usize;
        let comment_len = u16::from_le_bytes([zip_bytes[cursor + 32], zip_bytes[cursor + 33]]) as usize;
        let local_offset = u32::from_le_bytes(zip_bytes[cursor + 42..cursor + 46].try_into().unwrap()) as usize;

        let name_start = cursor + 46;
        let name_end = name_start + name_len;
        let next = name_end
            .checked_add(extra_len)
            .and_then(|v| v.checked_add(comment_len))
            .filter(|&v| v <= cd_end)
            .ok_or_else(|| "便携版压缩包条目越界".to_string())?;
        let name = std::str::from_utf8(&zip_bytes[name_start..name_end]).unwrap_or("");
        cursor = next;

        // Only accept exact top-level CtrlCtrl.exe (no path traversal or nested subdirs).
        if name.contains('/') || name.contains('\\') || name.contains("..") {
            continue;
        }
        if !name.eq_ignore_ascii_case("CtrlCtrl.exe") {
            continue;
        }
        if uncomp_size == 0 || uncomp_size > MAX_EXTRACTED_EXE_BYTES {
            return Err("压缩包内的主程序大小异常".into());
        }
        if local_offset + 30 > zip_bytes.len()
            || zip_bytes[local_offset..local_offset + 4] != [0x50, 0x4b, 0x03, 0x04]
        {
            return Err("便携版压缩包本地文件头损坏".into());
        }
        let local_name_len =
            u16::from_le_bytes([zip_bytes[local_offset + 26], zip_bytes[local_offset + 27]]) as usize;
        let local_extra_len =
            u16::from_le_bytes([zip_bytes[local_offset + 28], zip_bytes[local_offset + 29]]) as usize;
        let data_start = local_offset
            .checked_add(30)
            .and_then(|v| v.checked_add(local_name_len))
            .and_then(|v| v.checked_add(local_extra_len))
            .ok_or_else(|| "压缩包数据偏移溢出".to_string())?;
        let data_end = data_start
            .checked_add(comp_size)
            .filter(|&v| v <= zip_bytes.len())
            .ok_or_else(|| "压缩包数据范围越界".to_string())?;
        let compressed = &zip_bytes[data_start..data_end];

        let extracted = match method {
            0 => compressed.to_vec(),
            8 => {
                let mut decoder = flate2::read::DeflateDecoder::new(compressed)
                    .take(MAX_EXTRACTED_EXE_BYTES + 1);
                let mut out = Vec::with_capacity(uncomp_size.min(64 * 1024 * 1024) as usize);
                decoder
                    .read_to_end(&mut out)
                    .map_err(|e| format!("解压便携版更新失败: {e}"))?;
                out
            }
            other => return Err(format!("不支持的 ZIP 压缩算法 ({other})")),
        };

        if extracted.len() as u64 != uncomp_size {
            return Err("解压后的主程序大小与清单不符".into());
        }
        if crc32fast::hash(&extracted) != expected_crc {
            return Err("解压后的主程序 CRC32 校验失败".into());
        }
        if extracted.len() < 64 || &extracted[0..2] != b"MZ" {
            return Err("解压结果不是有效的 Windows 可执行文件".into());
        }
        return Ok(extracted);
    }

    Err("便携版压缩包中未找到 CtrlCtrl.exe".into())
}

fn move_file_replace(from: &Path, to: &Path, write_through: bool) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let from_w: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to_w: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    let flags = if write_through {
        MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
    } else {
        MOVEFILE_REPLACE_EXISTING
    };
    unsafe { MoveFileExW(PCWSTR(from_w.as_ptr()), PCWSTR(to_w.as_ptr()), flags) }
        .map_err(|e| format!("替换文件失败: {e}"))
}

/// Passive (`/P`), in-place overwrite without uninstalling (`/UPDATE`),
/// and auto-relaunch after success (`/R`) flags supported by Tauri's NSIS script.
const NSIS_UPDATE_ARGS: &[&str] = &["/P", "/UPDATE", "/R"];

fn launch_nsis_installer(installer: &Path) -> Result<(), String> {
    match Command::new(installer).args(NSIS_UPDATE_ARGS).spawn() {
        Ok(_) => Ok(()),
        Err(e) if e.raw_os_error() == Some(740) => {
            // ERROR_ELEVATION_REQUIRED: delegate to ShellExecuteW so UAC prompt is shown cleanly.
            use std::os::windows::ffi::OsStrExt;
            use windows::core::{w, PCWSTR};
            use windows::Win32::UI::Shell::ShellExecuteW;
            use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
            let file_w: Vec<u16> = installer.as_os_str().encode_wide().chain(Some(0)).collect();
            let params_w: Vec<u16> = NSIS_UPDATE_ARGS
                .join(" ")
                .encode_utf16()
                .chain(Some(0))
                .collect();
            let res = unsafe {
                ShellExecuteW(
                    None,
                    w!("open"),
                    PCWSTR(file_w.as_ptr()),
                    PCWSTR(params_w.as_ptr()),
                    PCWSTR::null(),
                    SW_SHOWNORMAL,
                )
            };
            if (res.0 as isize) <= 32 {
                Err("无法启动安装程序（请手动运行下载的安装包）".into())
            } else {
                Ok(())
            }
        }
        Err(e) => Err(format!("启动安装程序失败: {e}")),
    }
}

fn install_portable_exe(exe_bytes: &[u8]) -> Result<(), String> {
    let current_exe =
        std::env::current_exe().map_err(|e| format!("无法定位当前程序路径: {e}"))?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| "无法确定程序所在目录".to_string())?;
    let staged = staged_exe_path(&current_exe);
    let backup = backup_exe_path(&current_exe);

    {
        let mut f = File::create(&staged).map_err(|e| {
            format!(
                "当前目录无写入权限，无法原地替换便携版程序（{}）：{e}",
                exe_dir.display()
            )
        })?;
        f.write_all(exe_bytes)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("写入新版本程序失败: {e}"))?;
    }

    if backup.exists() {
        let _ = std::fs::remove_file(&backup);
    }

    if let Err(e) = move_file_replace(&current_exe, &backup, false) {
        let _ = std::fs::remove_file(&staged);
        return Err(format!("无法暂存旧版程序: {e}"));
    }

    if let Err(e) = move_file_replace(&staged, &current_exe, true) {
        let _ = move_file_replace(&backup, &current_exe, false);
        let _ = std::fs::remove_file(&staged);
        return Err(format!("无法写入新版程序: {e}"));
    }

    if let Err(e) = Command::new(&current_exe)
        .arg("--wait-pid")
        .arg(std::process::id().to_string())
        .spawn()
    {
        // Roll back if the new binary failed to launch.
        let _ = move_file_replace(&backup, &current_exe, false);
        return Err(format!("启动新版本失败，已自动回退到当前版本: {e}"));
    }

    Ok(())
}

fn safe_asset_filename(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains(':')
    {
        return Err("更新包文件名不合法".into());
    }
    Ok(trimmed.to_string())
}

fn schedule_app_exit(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(250));
        exit::request_quit(&app);
    });
}

#[tauri::command]
pub fn updater_get_state() -> UpdateState {
    get_state()
}

#[tauri::command]
pub async fn updater_check(app: AppHandle) -> Result<UpdateState, String> {
    check_for_updates_impl(&app, false).await
}

#[tauri::command]
pub fn updater_cancel_download(app: AppHandle) -> UpdateState {
    DOWNLOAD_GEN.fetch_add(1, Ordering::SeqCst);
    set_state(&app, |s| {
        if matches!(s.phase, UpdatePhase::Downloading | UpdatePhase::Verifying) {
            s.phase = if s.update.is_some() {
                UpdatePhase::Available
            } else {
                UpdatePhase::Idle
            };
            s.downloaded = 0;
            s.total = None;
            s.error = None;
        }
    })
}

#[tauri::command]
pub fn updater_skip_version(app: AppHandle, version: String) -> Result<config::Config, String> {
    let updated = config::update(serde_json::json!({ "skipped_update_version": version }))?;
    let _ = app.emit("config-changed", ());
    sync_tray(&app);
    Ok(updated)
}

#[tauri::command]
pub async fn updater_download_and_install(app: AppHandle) -> Result<(), String> {
    if DOWNLOAD_ACTIVE.swap(true, Ordering::SeqCst) {
        return Err("更新正在下载或安装中，请稍候".into());
    }
    let gen = DOWNLOAD_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    struct DownloadGuard;
    impl Drop for DownloadGuard {
        fn drop(&mut self) {
            DOWNLOAD_ACTIVE.store(false, Ordering::SeqCst);
        }
    }
    let _guard = DownloadGuard;

    let (info, install_kind) = {
        let state = STATE.read();
        let kind = if state.install_kind == "nsis" {
            InstallKind::Nsis
        } else {
            InstallKind::Portable
        };
        (state.update.clone(), kind)
    };

    let info = info.ok_or_else(|| "当前没有可安装的新版本，请先检查更新".to_string())?;
    if !is_newer_version(CURRENT_VERSION, &info.version) {
        return Err("当前已是最新版本".into());
    }
    let asset_name = safe_asset_filename(
        info.asset_name
            .as_deref()
            .ok_or_else(|| "该发行版未附带适用于当前安装方式的安装包，请前往 Releases 页面手动下载".to_string())?,
    )?;
    let asset_url = info
        .asset_url
        .as_deref()
        .filter(|u| is_trusted_download_url(u))
        .ok_or_else(|| "更新包下载地址不受信任或不可用".to_string())?;
    let checksums_url = info
        .checksums_url
        .as_deref()
        .filter(|u| is_trusted_download_url(u))
        .ok_or_else(|| "该发行版缺少 SHA256SUMS.txt 校验文件，已拒绝自动安装；请前往 Releases 页面核对后手动更新".to_string())?;

    let client = build_download_client()?;
    let updates_dir = paths::sub("updates");
    let final_path = updates_dir.join(&asset_name);
    let part_path = updates_dir.join(format!("{asset_name}.{gen}.part"));

    let run = async {
        // Step 1: Fetch SHA256SUMS.txt first so we fail fast if checksums are missing/unreachable.
        set_state(&app, |s| {
            s.phase = UpdatePhase::Downloading;
            s.downloaded = 0;
            s.total = info.asset_size;
            s.error = None;
        });

        let sum_resp = client
            .get(checksums_url)
            .send()
            .await
            .map_err(|e| format!("无法获取 SHA256SUMS.txt 校验文件: {e}"))?;
        if !sum_resp.status().is_success() {
            return Err(format!(
                "获取校验文件失败（状态码 {}）",
                sum_resp.status().as_u16()
            ));
        }
        let sum_text = http::read_text_limited(sum_resp, MAX_CHECKSUM_BYTES).await?;
        let expected_sha256 = parse_sha256_for_file(&sum_text, &asset_name)
            .ok_or_else(|| format!("SHA256SUMS.txt 中未找到 {asset_name} 的校验值，已中止更新"))?;

        if DOWNLOAD_GEN.load(Ordering::SeqCst) != gen {
            return Err("已取消下载".into());
        }

        // Step 2: Stream the release asset to disk while hashing incrementally.
        let mut resp = client
            .get(asset_url)
            .send()
            .await
            .map_err(|e| format!("下载更新包失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "下载更新包失败（状态码 {}）",
                resp.status().as_u16()
            ));
        }
        let total = resp.content_length().or(info.asset_size);
        if let Some(len) = total {
            if len > MAX_DOWNLOAD_BYTES {
                return Err("更新包体积超出安全限制".into());
            }
        }
        set_state(&app, |s| {
            s.total = total;
            s.downloaded = 0;
        });

        let mut file = File::create(&part_path)
            .map_err(|e| format!("无法创建临时更新文件: {e}"))?;
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now();

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("下载中断，请重试: {e}"))?
        {
            if DOWNLOAD_GEN.load(Ordering::SeqCst) != gen {
                drop(file);
                let _ = std::fs::remove_file(&part_path);
                return Err("已取消下载".into());
            }
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > MAX_DOWNLOAD_BYTES {
                drop(file);
                let _ = std::fs::remove_file(&part_path);
                return Err("更新包体积超出安全限制".into());
            }
            file.write_all(&chunk)
                .map_err(|e| format!("写入临时更新文件失败: {e}"))?;
            hasher.update(&chunk);
            if last_emit.elapsed() >= Duration::from_millis(120) {
                last_emit = Instant::now();
                let dl = downloaded;
                set_state(&app, |s| {
                    s.downloaded = dl;
                    s.total = total;
                });
            }
        }
        file.sync_all()
            .map_err(|e| format!("刷新更新文件失败: {e}"))?;
        drop(file);

        // Step 3: Verify SHA-256 checksum strictly before trusting the downloaded file.
        set_state(&app, |s| {
            s.phase = UpdatePhase::Verifying;
            s.downloaded = downloaded;
            s.total = total.or(Some(downloaded));
        });

        let actual_sha256 = hex::encode(hasher.finalize());
        if actual_sha256 != expected_sha256 {
            let _ = std::fs::remove_file(&part_path);
            return Err("SHA-256 校验失败，文件可能已损坏或被篡改，已中止更新".into());
        }

        if DOWNLOAD_GEN.load(Ordering::SeqCst) != gen {
            let _ = std::fs::remove_file(&part_path);
            return Err("已取消下载".into());
        }

        move_file_replace(&part_path, &final_path, true)?;

        // Step 4: Install according to NSIS vs Portable mode.
        set_state(&app, |s| {
            s.phase = UpdatePhase::Installing;
        });

        match install_kind {
            InstallKind::Nsis => {
                launch_nsis_installer(&final_path)?;
                schedule_app_exit(app.clone());
            }
            InstallKind::Portable => {
                let zip_bytes = std::fs::read(&final_path)
                    .map_err(|e| format!("无法读取已下载的便携版压缩包: {e}"))?;
                let exe_bytes = tokio::task::spawn_blocking(move || extract_exe_from_zip(&zip_bytes))
                    .await
                    .map_err(|e| format!("解压任务异常: {e}"))??;
                install_portable_exe(&exe_bytes)?;
                let _ = std::fs::remove_file(&final_path);
                schedule_app_exit(app.clone());
            }
        }
        Ok(())
    }
    .await;

    if let Err(ref err) = run {
        let _ = std::fs::remove_file(&part_path);
        if DOWNLOAD_GEN.load(Ordering::SeqCst) != gen {
            // Cancelled by user: state was already reset by updater_cancel_download.
            return Ok(());
        }
        set_state(&app, |s| {
            s.phase = UpdatePhase::Error;
            s.error = Some(err.clone());
        });
    }
    run
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::DeflateEncoder;
    use flate2::Compression;

    #[test]
    fn semver_comparison_handles_core_and_prereleases() {
        assert!(is_newer_version("0.1.1", "0.1.2"));
        assert!(is_newer_version("0.1.1", "v0.2.0"));
        assert!(is_newer_version("0.1.1", "1.0.0"));
        assert!(!is_newer_version("0.1.1", "0.1.1"));
        assert!(!is_newer_version("0.1.1", "0.1.0"));
        assert!(is_newer_version("0.2.0-beta.1", "0.2.0"));
        assert!(is_newer_version("0.2.0-beta.2", "0.2.0-beta.10"));
        assert!(!is_newer_version("0.2.0", "0.2.0-rc.1"));
        assert!(!is_newer_version("0.1.1", "invalid"));
    }

    #[test]
    fn parse_sha256_matches_standard_and_binary_formats() {
        let h1 = "a".repeat(64);
        let h2 = "b".repeat(64);
        let text = format!(
            "\u{feff}{h1}  CtrlCtrl_0.2.0_x64-setup.exe\n{h2} *CtrlCtrl_0.2.0_x64-portable.zip\n"
        );
        assert_eq!(
            parse_sha256_for_file(&text, "CtrlCtrl_0.2.0_x64-setup.exe").as_deref(),
            Some(h1.as_str())
        );
        assert_eq!(
            parse_sha256_for_file(&text, "ctrlctrl_0.2.0_x64-portable.zip").as_deref(),
            Some(h2.as_str())
        );
        assert!(parse_sha256_for_file(&text, "missing.exe").is_none());
        assert!(parse_sha256_for_file("short  CtrlCtrl_0.2.0_x64-setup.exe", "CtrlCtrl_0.2.0_x64-setup.exe").is_none());
    }

    #[test]
    fn parse_github_release_picks_asset_and_cleans_notes() {
        let json = serde_json::json!({
            "tag_name": "v0.2.0",
            "html_url": "https://github.com/yangxiaopeipei/ctrl-ctrl/releases/tag/v0.2.0",
            "published_at": "2026-12-20T10:00:00Z",
            "body": "### 更新内容 / What's Changed\n\n- 新增应用内更新\n\n---\n\n### 下载说明 / Downloads\n...",
            "draft": false,
            "assets": [
                {
                    "name": "CtrlCtrl_0.2.0_x64-setup.exe",
                    "browser_download_url": "https://github.com/yangxiaopeipei/ctrl-ctrl/releases/download/v0.2.0/CtrlCtrl_0.2.0_x64-setup.exe",
                    "size": 10000
                },
                {
                    "name": "CtrlCtrl_0.2.0_x64-portable.zip",
                    "browser_download_url": "https://github.com/yangxiaopeipei/ctrl-ctrl/releases/download/v0.2.0/CtrlCtrl_0.2.0_x64-portable.zip",
                    "size": 9000
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": "https://github.com/yangxiaopeipei/ctrl-ctrl/releases/download/v0.2.0/SHA256SUMS.txt",
                    "size": 256
                }
            ]
        })
        .to_string();

        let nsis = parse_github_release(&json, InstallKind::Nsis).unwrap().unwrap();
        assert_eq!(nsis.version, "0.2.0");
        assert_eq!(nsis.asset_name.as_deref(), Some("CtrlCtrl_0.2.0_x64-setup.exe"));
        assert_eq!(nsis.notes, "- 新增应用内更新");
        assert!(nsis.checksums_url.is_some());

        let portable = parse_github_release(&json, InstallKind::Portable).unwrap().unwrap();
        assert_eq!(portable.asset_name.as_deref(), Some("CtrlCtrl_0.2.0_x64-portable.zip"));
    }

    #[test]
    fn parse_github_release_rejects_untrusted_asset_hosts() {
        let json = serde_json::json!({
            "tag_name": "v0.2.0",
            "html_url": "https://evil.example/release",
            "assets": [
                {
                    "name": "CtrlCtrl_0.2.0_x64-setup.exe",
                    "browser_download_url": "https://evil.example/setup.exe",
                    "size": 100
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": "https://evil.example/SHA256SUMS.txt",
                    "size": 100
                }
            ]
        })
        .to_string();
        let info = parse_github_release(&json, InstallKind::Nsis).unwrap().unwrap();
        assert_eq!(info.release_url, RELEASES_PAGE);
        assert!(info.asset_url.is_none());
        assert!(info.checksums_url.is_none());
    }

    fn build_test_zip(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
        let mut buf = Vec::new();
        let mut cd = Vec::new();
        for &(name, data, deflate) in entries {
            let local_offset = buf.len() as u32;
            let crc = crc32fast::hash(data);
            let (method, payload): (u16, Vec<u8>) = if deflate {
                let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
                enc.write_all(data).unwrap();
                (8, enc.finish().unwrap())
            } else {
                (0, data.to_vec())
            };
            let name_bytes = name.as_bytes();
            // Local file header
            buf.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
            buf.extend_from_slice(&20u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&method.to_le_bytes());
            buf.extend_from_slice(&0u32.to_le_bytes());
            buf.extend_from_slice(&crc.to_le_bytes());
            buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
            buf.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(name_bytes);
            buf.extend_from_slice(&payload);

            // Central directory entry
            cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&crc.to_le_bytes());
            cd.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(data.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&local_offset.to_le_bytes());
            cd.extend_from_slice(name_bytes);
        }
        let cd_offset = buf.len() as u32;
        buf.extend_from_slice(&cd);
        // EOCD
        buf.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        buf.extend_from_slice(&(cd.len() as u32).to_le_bytes());
        buf.extend_from_slice(&cd_offset.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf
    }

    #[test]
    fn extract_exe_from_zip_handles_deflate_and_rejects_bad_entries() {
        let mut fake_exe = vec![b'M', b'Z'];
        fake_exe.extend_from_slice(&[0x90; 128]);
        let zip = build_test_zip(&[
            ("LICENSE", b"MITNC-1.1", true),
            ("../CtrlCtrl.exe", b"MZevil", true),
            ("CtrlCtrl.exe", &fake_exe, true),
        ]);
        let out = extract_exe_from_zip(&zip).unwrap();
        assert_eq!(out, fake_exe);

        // Non-MZ payload is rejected.
        let bad = build_test_zip(&[("CtrlCtrl.exe", &[0u8; 100], false)]);
        assert!(extract_exe_from_zip(&bad).is_err());
    }

    #[test]
    fn nsis_update_args_enable_passive_overwrite_and_relaunch() {
        assert_eq!(NSIS_UPDATE_ARGS, &["/P", "/UPDATE", "/R"]);
        assert!(NSIS_UPDATE_ARGS.iter().all(|a| !a.chars().any(char::is_whitespace)));
    }
}
