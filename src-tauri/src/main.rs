#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai;
mod apps;
mod bookmarks;
mod capture_live;
mod capture_toast;
mod clipboard;
mod commands;
mod config;
mod db;
mod everything;
mod exit;
mod files;
mod hook;
mod hotkeys;
mod http;
mod icons;
mod input;
mod matcher;
mod netinfo;
mod ocr;
mod paths;
mod pin;
mod rates;
mod screenshot;
mod shell;
mod snippets;
mod sysops;
mod translate;
mod tray;
mod updater;
mod window;

use std::time::Duration;
use tauri::{Emitter, Manager, WindowEvent};

fn main() {
    updater::wait_for_previous_instance();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            window::show(app, "search", None);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let handle = app.handle().clone();
            paths::init(app.path().app_data_dir()?);
            if config::load().is_err() {
                // A fallback configuration could silently re-enable clipboard monitoring.
                use windows::{core::{w, HSTRING}, Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK}};
                let message = HSTRING::from(format!(
                    "无法读取或迁移配置，已保留原文件并停止启动。\n\n请检查文件权限和格式。若更换了 Windows 账户或设备，请备份后将配置文件移出该目录，重新启动并填写密钥。\n\n{}",
                    paths::data_dir().join("config.json").display()
                ));
                unsafe { MessageBoxW(None, &message, w!("Ctrl Ctrl 配置加载失败"), MB_OK | MB_ICONERROR) };
                handle.exit(1);
                return Ok(());
            }
            db::init()?;
            let _ = snippets::reload();
            window::init_appearance(&handle);
            tray::create(&handle)?;
            window::start_foreground_tracking();
            hook::start(handle.clone());
            for e in hotkeys::apply(&handle) {
                eprintln!("hotkey error: {e}");
            }
            // In release builds, self-heal Windows Run registry if autostart is enabled
            // (covers app rename, moved exe path, or legacy WinGo entry cleanup).
            #[cfg(not(debug_assertions))]
            if config::get().launch_at_startup {
                if let Err(e) = commands::sync_autostart(&handle, true) {
                    eprintln!("autostart sync error: {e}");
                }
            }
            clipboard::start_watcher(handle.clone());
            updater::cleanup_after_update();
            updater::start_auto_check(handle.clone());

            // Index apps, files & bookmarks in the background, refresh periodically.
            std::thread::spawn(|| loop {
                apps::refresh();
                bookmarks::refresh();
                files::rebuild_index_if_needed();
                std::thread::sleep(Duration::from_secs(15 * 60));
            });

            if !std::env::args().any(|a| a == "--hidden") {
                window::show(&handle, "search", None);
            }
            Ok(())
        })
        .on_window_event(|w, event| {
            let label = w.label();
            if label == "screenshot" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let app = w.app_handle().clone();
                    let session_id = screenshot::current_session_id();
                    tauri::async_runtime::spawn_blocking(move || {
                        screenshot::abort_capture(&app, session_id)
                    });
                }
                return;
            }
            if label == "capture-bar" {
                if let WindowEvent::CloseRequested { .. } = event {
                    capture_live::cancel_if_running(w.app_handle());
                }
                return;
            }
            if label == "gif-preview" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = w.emit("gif-preview-close-requested", ());
                }
                return;
            }
            if label == "scroll-preview" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = w.emit("scroll-preview-close-requested", ());
                }
                return;
            }
            if label == "capture-toast" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    capture_toast::hide(w.app_handle());
                }
                return;
            }
            if label == "pin-bar" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    pin::hide_pin_bar(w.app_handle());
                }
                return;
            }
            if !matches!(label, "main" | "clipboard" | "translate") {
                return;
            }
            match event {
                WindowEvent::Focused(false) => window::on_blur_window(w.app_handle(), label),
                WindowEvent::ThemeChanged(_) => {
                    tray::update_icon(w.app_handle(), window::tray_is_dark());
                }
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    window::hide_label(w.app_handle(), label);
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_config,
            commands::get_hotkey_status,
            commands::get_hotkey_defaults,
            commands::update_config,
            commands::search_apps,
            files::file_index_status,
            commands::search_files,
            commands::preview_file,
            commands::everything_status,
            commands::launch_everything,
            commands::set_window_theme,
            commands::set_window_mode,
            commands::set_main_height,
            commands::launch_app,
            commands::open_path,
            commands::reveal_path,
            commands::run_as_admin,
            commands::open_with_dialog,
            commands::copy_file_entity,
            commands::trash_file,
            commands::close_window_handle,
            commands::open_url,
            commands::hide_window,
            commands::set_pinned,
            commands::report_settings_focus,
            commands::open_launcher,
            commands::open_clipboard,
            commands::open_translate,
            commands::resize_popup,
            commands::open_settings,
            commands::take_settings_tab,
            commands::open_data_dir,
            commands::reindex,
            commands::quit,
            commands::clip_list,
            commands::clip_text,
            commands::clip_image,
            commands::clip_thumb,
            commands::clip_paste,
            commands::clip_copy,
            commands::clip_delete,
            commands::clip_pin,
            commands::clip_clear,
            commands::clip_cleanup,
            commands::clip_stats,
            clipboard::write_sensitive_text,
            clipboard::clipboard_controls_get,
            clipboard::clipboard_controls_set,
            clipboard::clipboard_remove_items,
            clipboard::clipboard_clear_scope,
            clipboard::clipboard_edit_text,
            commands::copy_text,
            commands::paste_text,
            commands::translate,
            commands::cancel_translation,
            ai::ai_translate,
            ai::ai_translate_blocks,
            ai::ai_cancel,
            commands::magpie_base_url,
            ai::ai_models,
            ai::ai_test,
            commands::start_screenshot,
            commands::ocr_image,
            commands::ocr_languages,
            commands::vision_test,
            commands::translate_blocks,
            commands::cancel_translate_blocks,
            screenshot::screenshot_pending,
            screenshot::screenshot_hit_test,
            screenshot::screenshot_frame,
            screenshot::screenshot_ready,
            screenshot::screenshot_cancel,
            screenshot::screenshot_ack_escape,
            screenshot::screenshot_nudge_cursor,
            screenshot::screenshot_last_rect,
            screenshot::screenshot_refresh_color,
            screenshot::screenshot_copy_color,
            screenshot::screenshot_finish,
            screenshot::screenshot_stage,
            capture_live::screenshot_start_scroll,
            capture_live::screenshot_start_gif,
            capture_live::live_get_state,
            capture_live::live_toggle_auto_scroll,
            capture_live::live_set_scroll_dir,
            capture_live::live_scroll_undo,
            capture_live::live_toggle_pause,
            capture_live::live_set_fps,
            capture_live::live_gif_set_options,
            capture_live::live_gif_reselect,
            capture_live::live_gif_begin,
            capture_live::live_gif_stop_to_preview,
            capture_live::live_scroll_stop_to_preview,
            capture_live::live_finish,
            capture_live::live_cancel,
            capture_live::preview_session_id,
            capture_live::gif_preview_get_meta,
            capture_live::gif_preview_get_frame,
            capture_live::gif_preview_cancel_encode,
            capture_live::gif_preview_export,
            capture_live::gif_preview_rerecord,
            capture_live::gif_preview_close,
            capture_live::scroll_preview_get_meta,
            capture_live::scroll_preview_get_png,
            capture_live::scroll_preview_ocr,
            capture_live::scroll_preview_export,
            capture_live::scroll_preview_close,
            capture_toast::toast_get_state,
            capture_toast::toast_dismiss,
            capture_toast::toast_action,
            pin::pin_from_clipboard,
            pin::pin_from_clip,
            pin::pin_restore_last,
            pin::pin_get_init,
            pin::pin_get_image,
            pin::pin_ready,
            pin::pin_update_image,
            pin::pin_set_geometry,
            pin::pin_fit_geometry,
            pin::pin_set_resizable,
            pin::pin_sync_geometry,
            pin::pin_set_opacity,
            pin::pin_set_click_through,
            pin::pin_set_options,
            pin::pin_set_view,
            pin::pin_snap,
            pin::pin_set_all_hidden,
            pin::pin_capacity,
            pin::pin_close_all,
            pin::pin_close,
            pin::pin_abort_init,
            pin::pin_copy,
            pin::pin_save,
            pin::pin_start_drag,
            pin::pin_set_docked,
            pin::pin_bar_get_state,
            pin::pin_bar_show,
            pin::pin_bar_leave,
            pin::pin_bar_hover,
            pin::pin_bar_resize,
            pin::pin_bar_action,
            commands::snippet_list,
            commands::snippet_save,
            commands::snippet_delete,
            commands::snippet_expand,
            commands::snippet_paste,
            commands::list_windows,
            commands::focus_window,
            commands::list_processes,
            commands::kill_process,
            commands::run_system_action,
            commands::list_system_fonts,
            commands::search_bookmarks,
            commands::bookmark_count,
            commands::open_bookmark,
            commands::list_shells,
            commands::run_shell,
            commands::cancel_shell,
            commands::open_shell_terminal,
            commands::get_fx_rates,
            commands::compute_hashes,
            commands::net_local,
            commands::net_direct,
            commands::net_exit,
            commands::net_lookup,
            updater::updater_get_state,
            updater::updater_check,
            updater::updater_download_and_install,
            updater::updater_cancel_download,
            updater::updater_skip_version,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Ctrl Ctrl");
}
