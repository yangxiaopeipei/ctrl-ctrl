use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::AppHandle;
use windows::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};

static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);

// Terminate only this instance, even if its UI or runtime threads are stuck.
fn force_exit() {
    unsafe {
        let _ = TerminateProcess(GetCurrentProcess(), 1);
    }
    std::process::exit(1);
}

/// Give Tauri time to shut down normally, then recover if shutdown is blocked.
pub fn request_quit(app: &AppHandle) {
    if !QUIT_REQUESTED.swap(true, Ordering::SeqCst) {
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(5));
            force_exit();
        });
    }
    app.exit(0);
}
