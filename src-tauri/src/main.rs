#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[derive(Clone, Serialize)]
struct PttPayload {
    pressed: bool,
}

fn map_js_code_to_shortcut(code: &str) -> String {
    if let Some(letter) = code.strip_prefix("Key") {
        return letter.to_uppercase();
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        return digit.to_string();
    }
    match code {
        "Space" => "Space".to_string(),
        "Backquote" => "`".to_string(),
        other => other.to_string(),
    }
}

#[tauri::command]
fn set_global_ptt_key(app: AppHandle, enabled: bool, key_code: String) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    if !enabled || key_code.trim().is_empty() {
        return Ok(());
    }

    let shortcut = map_js_code_to_shortcut(&key_code);
    gs.on_shortcut(shortcut.as_str(), move |app_handle, _shortcut, event| {
        let pressed = matches!(event.state(), ShortcutState::Pressed);
        let _ = app_handle.emit("global-ptt", PttPayload { pressed });
    })
    .map_err(|e| format!("Falha ao registrar atalho global '{}': {}", shortcut, e))?;

    Ok(())
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn main() {
    tauri::Builder::default()
        // Instância única: impede abrir o app duas vezes e reabre/foca a janela já aberta
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![set_global_ptt_key])
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Abrir Open Speak", true, None::<&str>)?;
            let mute_item = MenuItem::with_id(app, "mute", "Mutar / Desmutar Microfone", true, None::<&str>)?;
            let deafen_item = MenuItem::with_id(app, "deafen", "Silenciar / Ativar Áudio", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Sair do Open Speak", true, None::<&str>)?;

            let menu = Menu::with_items(app, &[&show_item, &mute_item, &deafen_item, &sep, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("Open Speak")
                .show_menu_on_left_click(false)
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "show" => show_main_window(app_handle),
                    "mute" => {
                        let _ = app_handle.emit("tray-toggle-mute", ());
                    }
                    "deafen" => {
                        let _ = app_handle.emit("tray-toggle-deafen", ());
                    }
                    "quit" => {
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }

            tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Minimiza para a bandeja do Windows ao clicar no X, mantendo a call ativa
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("Erro ao iniciar Open Speak Desktop");
}
