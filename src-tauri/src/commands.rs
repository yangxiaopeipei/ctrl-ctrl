//! Tauri commands exposed to the frontend.
use crate::{
    apps::{self, AppItem},
    bookmarks::{self, BookmarkItem},
    clipboard::{self, Clip, ClipStats},
    config::{self, Config},
    db,
    everything::{self, EverythingStatus},
    files::{self, FileHit, FilePreview},
    hotkeys,
    netinfo::{self, IpGeo, IpLookupResult, LocalNetInfo},
    rates,
    shell::{self, ShellInfo, ShellOutput},
    snippets::{self, Snippet},
    sysops::{self, FontInfo, OpenWindow, ProcItem},
    translate::{self, TranslateResult},
    tray, window,
};
use std::collections::HashMap;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
pub fn get_config() -> Config {
    config::get()
}

/// Syncs Windows startup registry (`HKCU\...\Run\Ctrl Ctrl`) with config.
/// Always re-applies `enable()` when true so moved/renamed binaries self-heal their path,
/// and removes any orphaned legacy `WinGo` / `Pipe` startup entries pointing to older exe names.
pub fn sync_autostart(app: &AppHandle, want_enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    cleanup_legacy_autostart();
    let al = app.autolaunch();
    if want_enabled {
        al.enable().map_err(|e| format!("开机启动设置失败: {e}"))
    } else if al.is_enabled().unwrap_or(false) {
        al.disable().map_err(|e| format!("关闭开机启动失败: {e}"))
    } else {
        Ok(())
    }
}

fn cleanup_legacy_autostart() {
    use std::ffi::c_void;
    use windows::core::{w, PCWSTR};
    use windows::Win32::System::Registry::{
        RegDeleteKeyValueW, RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ,
    };
    let subkey = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    let entries: [(PCWSTR, &str); 2] = [(w!("WinGo"), "wingo.exe"), (w!("Pipe"), "pipe.exe")];
    for (name, exe_needle) in entries {
        let mut size: u32 = 0;
        let st = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey,
                name,
                RRF_RT_REG_SZ,
                None,
                None,
                Some(&mut size),
            )
        };
        if st.0 != 0 || size == 0 || size > 4096 {
            continue;
        }
        let mut buf = vec![0u16; (size as usize / 2) + 1];
        let st = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey,
                name,
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut c_void),
                Some(&mut size),
            )
        };
        if st.0 != 0 {
            continue;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let val = String::from_utf16_lossy(&buf[..end]).to_lowercase();
        if val.contains(exe_needle) && val.contains("--hidden") {
            unsafe {
                let _ = RegDeleteKeyValueW(HKEY_CURRENT_USER, subkey, name);
            }
        }
    }
}

#[tauri::command]
pub async fn save_config(app: AppHandle, config: Config) -> Result<Vec<String>, String> {
    let old = config::get();
    config::save(config.clone())?;
    let mut errors = hotkeys::apply(&app);
    if let Err(e) = sync_autostart(&app, config.launch_at_startup) {
        errors.push(e);
    }
    if old.file_dirs != config.file_dirs || old.use_everything != config.use_everything {
        std::thread::spawn(files::rebuild_index_if_needed);
    }
    if old.bookmarks_enabled != config.bookmarks_enabled {
        std::thread::spawn(bookmarks::refresh);
    }
    if old.clipboard_max != config.clipboard_max
        || old.clipboard_retention_days != config.clipboard_retention_days
    {
        let _ = tauri::async_runtime::spawn_blocking(clipboard::cleanup_now).await;
    }
    tray::update_icon(&app, window::tray_is_dark());
    let _ = app.emit("config-changed", ());
    Ok(errors)
}

#[tauri::command]
pub async fn search_apps(query: String) -> Vec<AppItem> {
    tauri::async_runtime::spawn_blocking(move || apps::search(&query, 9))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn search_files(query: String, limit: usize) -> Vec<FileHit> {
    tauri::async_runtime::spawn_blocking(move || files::search(&query, limit))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn preview_file(path: String) -> Result<FilePreview, String> {
    tauri::async_runtime::spawn_blocking(move || files::preview(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn everything_status() -> EverythingStatus {
    tauri::async_runtime::spawn_blocking(everything::status)
        .await
        .unwrap_or(EverythingStatus {
            running: false,
            installed: false,
            exe_path: None,
        })
}

#[tauri::command]
pub async fn launch_everything() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(everything::launch)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn set_window_theme(app: AppHandle, dark: bool, skin: Option<String>) {
    window::set_theme(&app, dark, skin.as_deref());
}

#[tauri::command]
pub fn set_window_mode(mode: String) {
    window::set_mode(&mode);
}

#[tauri::command]
pub fn set_main_height(app: AppHandle, height: f64) {
    window::resize_main_height(&app, height);
}

#[tauri::command]
pub async fn launch_app(app: AppHandle, id: String) -> Result<(), String> {
    window::hide(&app);
    tauri::async_runtime::spawn_blocking(move || {
        db::record_usage(&format!("app:{id}"));
        apps::launch(&id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_path(app: AppHandle, path: String) -> Result<(), String> {
    window::hide(&app);
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn reveal_path(app: AppHandle, path: String) -> Result<(), String> {
    let norm = path.trim().replace('/', "\\");
    let p = std::path::Path::new(&norm);
    if !p.exists() {
        return Err("该应用为系统或商店应用，无传统本地文件夹可定位".into());
    }
    window::hide(&app);
    app.opener()
        .reveal_item_in_dir(&norm)
        .or_else(|_| {
            std::process::Command::new("explorer.exe")
                .arg(format!("/select,{norm}"))
                .spawn()
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
        .map_err(|e| format!("打开所在文件夹失败: {e}"))
}

#[tauri::command]
pub async fn run_as_admin(app: AppHandle, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || sysops::run_as_admin(&app, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_with_dialog(app: AppHandle, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || sysops::open_with_dialog(&app, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn copy_file_entity(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let norm = path.trim().replace('/', "\\");
        if !std::path::Path::new(&norm).exists() {
            return Err("文件不存在".into());
        }
        clipboard::copy_files(&[&norm])
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn trash_file(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || sysops::move_to_trash(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn close_window_handle(hwnd: isize) {
    sysops::close_window(hwnd);
}

#[tauri::command]
pub async fn open_url(app: AppHandle, win: tauri::WebviewWindow, url: String) -> Result<(), String> {
    if win.label() != "settings" {
        window::hide_label(&app, win.label());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn hide_window(app: AppHandle, win: tauri::WebviewWindow) {
    window::hide_label(&app, win.label());
}

#[tauri::command]
pub fn set_pinned(win: tauri::WebviewWindow, pinned: bool) {
    window::set_pinned_window(win.label(), pinned);
}

#[tauri::command]
pub fn open_launcher(app: AppHandle, mode: Option<String>, text: Option<String>) {
    let target = mode.as_deref().unwrap_or("search");
    window::show_main(&app, target, text);
}

#[tauri::command]
pub fn open_clipboard(app: AppHandle, query: Option<String>) {
    window::show_clipboard(&app, query);
}

#[tauri::command]
pub fn open_translate(app: AppHandle, text: Option<String>, expand: Option<bool>) {
    window::show_translate(&app, text, expand);
}

#[tauri::command]
pub fn resize_popup(app: AppHandle, win: tauri::WebviewWindow, width: f64, height: f64) {
    window::resize_popup(&app, win.label(), width, height);
}

#[tauri::command]
pub async fn open_settings(app: AppHandle, tab: Option<String>) {
    window::open_settings(&app, tab.as_deref());
}

#[tauri::command]
pub fn take_settings_tab() -> Option<&'static str> {
    window::take_settings_tab()
}

#[tauri::command]
pub fn open_data_dir(app: AppHandle) -> Result<(), String> {
    let dir = crate::paths::data_dir().to_string_lossy().to_string();
    app.opener()
        .open_path(dir, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn reindex() {
    std::thread::spawn(|| {
        apps::refresh();
        files::rebuild_index_if_needed();
        bookmarks::refresh();
    });
}

#[tauri::command]
pub fn quit(app: AppHandle) {
    crate::exit::request_quit(&app);
}

#[tauri::command]
pub async fn clip_list(query: String, limit: u32) -> Result<Vec<Clip>, String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::list(&query, limit))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clip_image(id: i64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::image_data_url(id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clip_thumb(id: i64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::thumb_data_url(id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clip_paste(app: AppHandle, win: tauri::WebviewWindow, id: i64) -> Result<(), String> {
    let label = win.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let clip = clipboard::get(id)?;
        clipboard::write(&clip)?;
        window::paste_from_window(&app, &label);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clip_copy(id: i64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::write(&clipboard::get(id)?))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clip_delete(app: AppHandle, id: i64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::delete(id))
        .await
        .map_err(|e| e.to_string())??;
    let _ = app.emit("clipboard-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn clip_pin(app: AppHandle, id: i64, pinned: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::set_pinned(id, pinned))
        .await
        .map_err(|e| e.to_string())??;
    let _ = app.emit("clipboard-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn clip_clear(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(clipboard::clear)
        .await
        .map_err(|e| e.to_string())??;
    let _ = app.emit("clipboard-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn clip_cleanup(app: AppHandle) -> Result<usize, String> {
    let removed = tauri::async_runtime::spawn_blocking(clipboard::cleanup_now)
        .await
        .map_err(|e| e.to_string())??;
    if removed > 0 {
        let _ = app.emit("clipboard-changed", ());
    }
    Ok(removed)
}

#[tauri::command]
pub async fn clip_stats() -> Result<ClipStats, String> {
    tauri::async_runtime::spawn_blocking(clipboard::stats)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn copy_text(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || clipboard::set_text(&text))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn paste_text(app: AppHandle, win: tauri::WebviewWindow, text: String) -> Result<(), String> {
    let label = win.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        clipboard::set_text(&text)?;
        window::paste_from_window(&app, &label);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn translate(text: String, provider: String, to: String) -> Result<TranslateResult, String> {
    translate::translate(config::get(), text, provider, to).await
}

#[tauri::command]
pub async fn start_screenshot(win: tauri::WebviewWindow, intent: String) -> Result<(), String> {
    if win.label() != "main" {
        return Err("请从启动器打开截图".into());
    }
    let app = win.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::screenshot::start_capture_from_launcher(&app, &intent)
    })
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ocr_image(
    win: tauri::WebviewWindow,
    pin_id: String,
    engine: Option<String>,
    lang: Option<String>,
    vision_translate_to: Option<String>,
) -> Result<crate::ocr::OcrResponse, String> {
    if !win.label().starts_with("pin-") || win.label() != pin_id {
        return Err("只能识别当前贴图".into());
    }
    let (rgba, width, height) = crate::pin::image_rgba(&pin_id)?;
    let cfg = config::get();
    let lang = lang.unwrap_or_else(|| cfg.ocr_lang.clone());
    crate::ocr::recognize(
        cfg, rgba, width, height, engine.unwrap_or_else(|| "windows".into()), lang,
        vision_translate_to,
    )
    .await
}

#[tauri::command]
pub async fn ocr_languages() -> Result<Vec<crate::ocr::OcrLangInfo>, String> {
    tauri::async_runtime::spawn_blocking(crate::ocr::languages)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn vision_test(
    win: tauri::WebviewWindow,
    base: String,
    key: String,
    model: String,
) -> Result<(), String> {
    if win.label() != "settings" {
        return Err("请在设置中测试连接".into());
    }
    let mut cfg = config::get();
    cfg.vision_api_base = base;
    cfg.vision_api_key = key;
    cfg.vision_api_model = model;
    crate::ocr::vision_test(cfg).await
}

#[tauri::command]
pub async fn translate_blocks(
    win: tauri::WebviewWindow,
    blocks: Vec<String>,
    provider: String,
    to: String,
    request_id: String,
) -> Result<Vec<String>, String> {
    if !win.label().starts_with("pin-") {
        return Err("请从贴图翻译文字".into());
    }
    translate::translate_blocks(config::get(), blocks, provider, to, win.label().to_owned(), request_id).await
}

#[tauri::command]
pub fn cancel_translate_blocks(win: tauri::WebviewWindow, request_id: String) -> Result<(), String> {
    if !win.label().starts_with("pin-") {
        return Err("请从贴图翻译文字".into());
    }
    translate::cancel_blocks(win.label(), &request_id);
    Ok(())
}

// ---------------- Snippets ----------------

#[tauri::command]
pub async fn snippet_list(query: String) -> Vec<Snippet> {
    tauri::async_runtime::spawn_blocking(move || snippets::list(&query, 200))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn snippet_save(
    id: Option<i64>,
    name: String,
    keyword: String,
    content: String,
) -> Result<Snippet, String> {
    tauri::async_runtime::spawn_blocking(move || snippets::save(id, name, keyword, content))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn snippet_delete(id: i64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || snippets::delete(id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn snippet_expand(template: String) -> String {
    tauri::async_runtime::spawn_blocking(move || snippets::expand(&template))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn snippet_paste(app: AppHandle, id: i64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || snippets::paste(&app, id))
        .await
        .map_err(|e| e.to_string())?
}

// ---------------- Windows / Processes / System Actions ----------------

#[tauri::command]
pub async fn list_windows(app: AppHandle, query: String) -> Vec<OpenWindow> {
    let own = app
        .get_webview_window("main")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize)
        .unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || sysops::list_windows(&query, own))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub fn focus_window(app: AppHandle, hwnd: isize) {
    sysops::focus_window(&app, hwnd);
}

#[tauri::command]
pub async fn list_processes(query: String) -> Vec<ProcItem> {
    tauri::async_runtime::spawn_blocking(move || sysops::list_processes(&query))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn kill_process(pid: u32) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || sysops::kill_process(pid))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn run_system_action(app: AppHandle, action: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || sysops::run_action(&app, &action))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_system_fonts() -> Vec<FontInfo> {
    tauri::async_runtime::spawn_blocking(sysops::list_system_fonts)
        .await
        .unwrap_or_default()
}

// ---------------- Bookmarks ----------------

#[tauri::command]
pub fn search_bookmarks(query: String, limit: usize) -> Vec<BookmarkItem> {
    bookmarks::search(&query, limit)
}

#[tauri::command]
pub fn bookmark_count() -> usize {
    bookmarks::count()
}

#[tauri::command]
pub async fn open_bookmark(app: AppHandle, url: String) -> Result<(), String> {
    db::record_usage(&format!("bm:{url}"));
    window::hide(&app);
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

// ---------------- Direct Shell Execution ----------------

#[tauri::command]
pub async fn list_shells() -> Vec<ShellInfo> {
    tauri::async_runtime::spawn_blocking(shell::list_shells)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn run_shell(
    command: String,
    shell: String,
    cwd: Option<String>,
) -> Result<ShellOutput, String> {
    tauri::async_runtime::spawn_blocking(move || shell::run(&command, &shell, cwd))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cancel_shell() -> bool {
    tauri::async_runtime::spawn_blocking(shell::cancel)
        .await
        .unwrap_or(false)
}

#[tauri::command]
pub fn open_shell_terminal(
    app: AppHandle,
    command: String,
    shell: String,
    cwd: Option<String>,
) -> Result<(), String> {
    shell::open_in_terminal(&app, &command, &shell, cwd)
}

// ---------------- FX Rates & Crypto Hash ----------------

#[tauri::command]
pub async fn get_fx_rates(force: Option<bool>) -> rates::FxRatesSnapshot {
    rates::get_rates(force.unwrap_or(false)).await
}

#[tauri::command]
pub fn compute_hashes(text: String) -> HashMap<String, String> {
    use sha2::{Digest, Sha256, Sha512};
    let bytes = text.as_bytes();
    let mut map = HashMap::new();
    map.insert("md5".into(), format!("{:x}", md5::compute(bytes)));
    map.insert("sha256".into(), hex::encode(Sha256::digest(bytes)));
    map.insert("sha512".into(), hex::encode(Sha512::digest(bytes)));
    map
}

// ---------------- IP & Network Tool ----------------

#[tauri::command]
pub async fn net_local() -> Result<LocalNetInfo, String> {
    tauri::async_runtime::spawn_blocking(netinfo::local_info)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn net_direct() -> Option<IpGeo> {
    netinfo::public_direct().await
}

#[tauri::command]
pub async fn net_exit() -> Option<IpGeo> {
    netinfo::public_exit().await
}

#[tauri::command]
pub async fn net_lookup(target: String) -> Result<IpLookupResult, String> {
    netinfo::lookup(&target).await
}
