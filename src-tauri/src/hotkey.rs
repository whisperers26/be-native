use crate::config::{get, set};
use crate::window::{
    input_translate, ocr_copy, ocr_recognize, ocr_translate, selection_translate,
};
use crate::writing::selection_writing;
use crate::APP;
use log::{info, warn};
use tauri::{AppHandle, GlobalShortcutManager};

fn register<F>(app_handle: &AppHandle, name: &str, handler: F, key: &str) -> Result<(), String>
where
    F: Fn() + Send + 'static,
{
    let hotkey = {
        if key.is_empty() {
            match get(name) {
                Some(v) => v.as_str().ok_or("invalid shortcut setting")?.to_string(),
                None => {
                    set(name, "");
                    String::new()
                }
            }
        } else {
            key.to_string()
        }
    };

    if !hotkey.is_empty() {
        match app_handle
            .global_shortcut_manager()
            .register(hotkey.as_str(), handler)
        {
            Ok(()) => {
                info!("Registered global shortcut: {} for {}", hotkey, name);
            }
            Err(e) => {
                warn!("Failed to register global shortcut: {} {:?}", hotkey, e);
                return Err(e.to_string());
            }
        };
    }
    Ok(())
}

fn register_all(mut register_one: impl FnMut(&str) -> Result<(), String>) -> Result<(), String> {
    let mut failures = Vec::new();
    for name in [
        "hotkey_selection_translate",
        "hotkey_input_translate",
        "hotkey_ocr_recognize",
        "hotkey_ocr_translate",
        "hotkey_ocr_copy",
        "hotkey_selection_writing",
    ] {
        if let Err(error) = register_one(name) {
            failures.push(format!("{name}: {error}"));
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("\n"))
    }
}

#[test]
fn a_conflict_does_not_disable_later_selection_shortcuts() {
    let mut registered = Vec::new();
    let result = register_all(|name| match name {
        "hotkey_input_translate" | "hotkey_ocr_copy" => Err("already in use".into()),
        _ => {
            registered.push(name.to_string());
            Ok(())
        }
    });
    assert!(registered
        .iter()
        .any(|name| name == "hotkey_selection_writing"));
    let error = result.unwrap_err();
    assert!(error.contains("hotkey_input_translate"));
    assert!(error.contains("hotkey_ocr_copy"));
}

// Register global shortcuts
pub fn register_shortcut(shortcut: &str) -> Result<(), String> {
    let app_handle = APP.get().unwrap();
    match shortcut {
        "hotkey_selection_translate" => register(
            app_handle,
            "hotkey_selection_translate",
            selection_translate,
            "",
        )?,
        "hotkey_input_translate" => {
            register(app_handle, "hotkey_input_translate", input_translate, "")?
        }
        "hotkey_ocr_recognize" => register(app_handle, "hotkey_ocr_recognize", ocr_recognize, "")?,
        "hotkey_ocr_translate" => register(app_handle, "hotkey_ocr_translate", ocr_translate, "")?,
        "hotkey_ocr_copy" => register(app_handle, "hotkey_ocr_copy", ocr_copy, "")?,
        "hotkey_selection_writing" => {
            register(app_handle, "hotkey_selection_writing", selection_writing, "")?
        }
        "all" => register_all(register_shortcut)?,
        _ => {}
    }
    Ok(())
}

#[tauri::command]
pub fn register_shortcut_by_frontend(name: &str, shortcut: &str) -> Result<(), String> {
    let app_handle = APP.get().unwrap();
    match name {
        "hotkey_selection_translate" => register(
            app_handle,
            "hotkey_selection_translate",
            selection_translate,
            shortcut,
        )?,
        "hotkey_input_translate" => register(
            app_handle,
            "hotkey_input_translate",
            input_translate,
            shortcut,
        )?,
        "hotkey_ocr_recognize" => {
            register(app_handle, "hotkey_ocr_recognize", ocr_recognize, shortcut)?
        }
        "hotkey_ocr_translate" => {
            register(app_handle, "hotkey_ocr_translate", ocr_translate, shortcut)?
        }
        "hotkey_ocr_copy" => register(app_handle, "hotkey_ocr_copy", ocr_copy, shortcut)?,
        "hotkey_selection_writing" => register(
            app_handle,
            "hotkey_selection_writing",
            selection_writing,
            shortcut,
        )?,
        _ => {}
    }
    Ok(())
}
