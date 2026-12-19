use crate::window::text_translate;
use std::sync::Mutex;
use tauri::{ClipboardManager, Manager};

pub struct ClipboardMonitorEnableWrapper(pub Mutex<String>);

// A selection copy or a replacement borrows the clipboard until its old contents are back.
pub static CLIPBOARD_USE: Mutex<()> = Mutex::new(());

fn monitor_text(read: impl FnOnce() -> Option<String>) -> Option<String> {
    let _guard = CLIPBOARD_USE.try_lock().ok()?;
    read()
}

#[test]
fn the_monitor_skips_temporary_selection_text() {
    let guard = CLIPBOARD_USE.lock().unwrap();
    assert_eq!(monitor_text(|| Some("temporary".into())), None);
    drop(guard);
    assert_eq!(
        monitor_text(|| Some("user copy".into())),
        Some("user copy".into())
    );
}

pub fn start_clipboard_monitor(app_handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut pre_text = "".to_string();
        loop {
            let handle = app_handle.app_handle();
            let state = handle.state::<ClipboardMonitorEnableWrapper>();
            if let Ok(clipboard_monitor) = state.0.try_lock() {
                if clipboard_monitor.contains("true") {
                    if let Some(v) =
                        monitor_text(|| app_handle.clipboard_manager().read_text().ok().flatten())
                    {
                        if v != pre_text {
                            text_translate(v.clone());
                            pre_text = v;
                        }
                    }
                } else {
                    break;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    });
}
