// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent_cli;
mod clipboard;
mod cmd;
mod config;
mod drag_guard;
mod error;
mod hotkey;
mod lang_detect;
mod placement;
mod replace;
mod screenshot;
mod selected_text;
mod server;
mod system_ocr;
mod system_tts;
mod tray;
mod updater;
mod window;
mod writing;

use agent_cli::{agent_cli_models, agent_cli_run};
use clipboard::*;
use cmd::*;
use config::*;
use hotkey::*;
use lang_detect::*;
use log::info;
use once_cell::sync::OnceCell;
use screenshot::screenshot;
use server::*;
use std::sync::Mutex;
use system_ocr::*;
use system_tts::*;
use tauri::api::notification::Notification;
use tauri::Manager;
use tauri_plugin_log::LogTarget;
use tray::*;
use updater::check_update;
use window::config_window;
use window::cursor_position;
use window::fit_translate_window;
use window::focus_window;
use window::show_window;
use window::test_mode;
use window::translate_replace;
use window::translate_window_opened;
use window::translate_window_origin;
use window::translate_window_waiting;
use window::updater_window;
use writing::{fit_writing_window, get_writing_text, writing_replace, WritingText};

// Global AppHandle
pub static APP: OnceCell<tauri::AppHandle> = OnceCell::new();

// None is an unreadable selection. An empty text sent over HTTP is still Some("").
pub struct StringWrapper(pub Mutex<Option<String>>);

fn main() {
    let mut context = tauri::generate_context!();
    // A debug build says so in its name, to tell it apart from an installed release.
    if cfg!(debug_assertions) {
        context.package_info_mut().name.push_str(" (Debug)");
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, cwd| {
            Notification::new(&app.config().tauri.bundle.identifier)
                .title("The program is already running. Please do not start it again!")
                .body(cwd)
                .icon("pot")
                .show()
                .unwrap();
        }))
        .plugin(
            tauri_plugin_log::Builder::default()
                .targets([LogTarget::LogDir, LogTarget::Stdout])
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_fs_watch::init())
        .system_tray(tauri::SystemTray::new())
        .setup(|app| {
            info!("============== Start App ==============");
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                let trusted =
                    macos_accessibility_client::accessibility::application_is_trusted_with_prompt();
                info!("MacOS Accessibility Trusted: {}", trusted);
            }
            // Global AppHandle
            APP.get_or_init(|| app.handle());
            // Init Config
            info!("Init Config Store");
            init_config(app);
            // Check First Run
            if is_first_run() {
                // Open Config Window
                info!("First Run, opening config window");
                config_window();
            }
            app.manage(StringWrapper(Mutex::new(None)));
            app.manage(WritingText(Mutex::new("".to_string())));
            // Update Tray Menu
            update_tray(app.app_handle(), "".to_string(), "".to_string());
            // Start http server
            start_server();
            // Register Global Shortcut
            match register_shortcut("all") {
                Ok(()) => {}
                Err(e) => Notification::new(app.config().tauri.bundle.identifier.clone())
                    .title("Failed to register global shortcut")
                    .body(&e)
                    .icon("pot")
                    .show()
                    .unwrap(),
            }
            match get("proxy_enable") {
                Some(v) => {
                    if v.as_bool().unwrap() && get("proxy_host").map_or(false, |host| !host.as_str().unwrap().is_empty()) {
                        let _ = set_proxy();
                    }
                }
                None => {}
            }
            // Check Update
            check_update(app.handle());
            // Local detection is the default, so it is warmed up when no engine has been chosen too
            if get("translate_detect_engine").map_or(true, |engine| engine.as_str().unwrap() == "local") {
                init_lang_detect();
            }
            let clipboard_monitor = match get("clipboard_monitor") {
                Some(v) => v.as_bool().unwrap(),
                None => {
                    set("clipboard_monitor", false);
                    false
                }
            };
            app.manage(ClipboardMonitorEnableWrapper(Mutex::new(
                clipboard_monitor.to_string(),
            )));
            start_clipboard_monitor(app.handle());
            // Start the sessions that wait for a Claude Code or Codex translation
            agent_cli::sync();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            reload_store,
            get_text,
            cut_image,
            get_base64,
            copy_img,
            system_ocr,
            system_tts,
            set_proxy,
            unset_proxy,
            run_binary,
            open_devtools,
            register_shortcut_by_frontend,
            update_tray,
            updater_window,
            screenshot,
            cursor_position,
            show_window,
            focus_window,
            fit_translate_window,
            translate_window_waiting,
            translate_window_origin,
            translate_window_opened,
            test_mode,
            lang_detect,
            agent_cli_run,
            agent_cli_models,
            get_writing_text,
            fit_writing_window,
            writing_replace,
            translate_replace,
            install_plugin,
            font_list
        ])
        .on_system_tray_event(tray_event_handler)
        .build(context)
        .expect("error while running tauri application")
        // 窗口关闭不退出
        .run(|_app_handle, event| match event {
            tauri::RunEvent::ExitRequested { api, .. } => api.prevent_exit(),
            tauri::RunEvent::Exit => agent_cli::shutdown(),
            _ => {}
        });
}
