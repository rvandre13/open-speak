#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_updater::UpdaterExt;

#[derive(Clone, Serialize)]
struct PttPayload {
    pressed: bool,
}

#[derive(Clone, Serialize)]
struct GlobalShortcutsResult {
    ptt: bool,
    mute: bool,
    deafen: bool,
}

#[derive(Clone, Serialize)]
struct UpdateStatusPayload {
    status: String,
    version: String,
    message: String,
    percent: u8,
}

struct PendingDeepLink(Mutex<Option<String>>);

fn extract_deep_link(args: &[String]) -> Option<String> {
    args.iter()
        .find(|arg| arg.to_lowercase().starts_with("openspeak://"))
        .cloned()
}

fn map_js_key_part(code: &str) -> String {
    if let Some(letter) = code.strip_prefix("Key") {
        return letter.to_uppercase();
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        return digit.to_string();
    }
    match code {
        "Ctrl" | "Control" => "Control".to_string(),
        "Alt" => "Alt".to_string(),
        "Shift" => "Shift".to_string(),
        "Space" => "Space".to_string(),
        "Backquote" => "`".to_string(),
        other => other.to_string(),
    }
}

fn map_js_shortcut_to_tauri(raw: &str) -> String {
    raw.split('+')
        .map(|part| map_js_key_part(part.trim()))
        .filter(|part| !part.is_empty())
        .collect::<Vec<String>>()
        .join("+")
}

#[tauri::command]
fn set_global_shortcuts(
    app: AppHandle,
    ptt_enabled: bool,
    ptt_shortcut: String,
    mute_shortcut: String,
    deafen_shortcut: String,
) -> Result<GlobalShortcutsResult, String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut result = GlobalShortcutsResult {
        ptt: false,
        mute: false,
        deafen: false,
    };

    if ptt_enabled && !ptt_shortcut.trim().is_empty() {
        let shortcut = map_js_shortcut_to_tauri(&ptt_shortcut);
        if !shortcut.is_empty() {
            if gs
                .on_shortcut(shortcut.as_str(), move |app_handle, _shortcut, event| {
                    let pressed = matches!(event.state(), ShortcutState::Pressed);
                    let _ = app_handle.emit("global-ptt", PttPayload { pressed });
                })
                .is_ok()
            {
                result.ptt = true;
            }
        }
    }

    if !mute_shortcut.trim().is_empty() {
        let shortcut = map_js_shortcut_to_tauri(&mute_shortcut);
        if !shortcut.is_empty() {
            if gs
                .on_shortcut(shortcut.as_str(), move |app_handle, _shortcut, event| {
                    if matches!(event.state(), ShortcutState::Pressed) {
                        let _ = app_handle.emit("global-toggle-mute", ());
                    }
                })
                .is_ok()
            {
                result.mute = true;
            }
        }
    }

    if !deafen_shortcut.trim().is_empty() {
        let shortcut = map_js_shortcut_to_tauri(&deafen_shortcut);
        if !shortcut.is_empty() {
            if gs
                .on_shortcut(shortcut.as_str(), move |app_handle, _shortcut, event| {
                    if matches!(event.state(), ShortcutState::Pressed) {
                        let _ = app_handle.emit("global-toggle-deafen", ());
                    }
                })
                .is_ok()
            {
                result.deafen = true;
            }
        }
    }

    Ok(result)
}

#[tauri::command]
fn take_pending_deep_link(state: State<'_, PendingDeepLink>) -> Option<String> {
    if let Ok(mut guard) = state.0.lock() {
        return guard.take();
    }
    None
}

async fn run_auto_update(app: AppHandle, silent_when_latest: bool) -> Result<String, String> {
    let updater = app
        .updater()
        .map_err(|e| format!("Updater indisponível: {}", e))?;

    match updater.check().await {
        Ok(Some(update)) => {
            let new_ver = update.version.clone();
            let _ = app.emit(
                "update-status",
                UpdateStatusPayload {
                    status: "downloading".to_string(),
                    version: new_ver.clone(),
                    message: format!("Nova versão v{} encontrada! Baixando atualização...", new_ver),
                    percent: 0,
                },
            );

            let progress_app = app.clone();
            let progress_ver = new_ver.clone();
            let mut downloaded: u64 = 0;

            if let Err(err) = update
                .download_and_install(
                    move |chunk_len, content_len| {
                        downloaded += chunk_len as u64;
                        if let Some(total) = content_len {
                            if total > 0 {
                                let pct = ((downloaded * 100) / total).min(100) as u8;
                                let _ = progress_app.emit(
                                    "update-status",
                                    UpdateStatusPayload {
                                        status: "downloading".to_string(),
                                        version: progress_ver.clone(),
                                        message: String::new(),
                                        percent: pct,
                                    },
                                );
                            }
                        }
                    },
                    || {},
                )
                .await
            {
                let err_msg = format!("Erro ao instalar atualização: {}", err);
                let _ = app.emit(
                    "update-status",
                    UpdateStatusPayload {
                        status: "error".to_string(),
                        version: new_ver,
                        message: err_msg.clone(),
                        percent: 0,
                    },
                );
                return Err(err_msg);
            }

            let _ = app.emit(
                "update-status",
                UpdateStatusPayload {
                    status: "restarting".to_string(),
                    version: new_ver,
                    message: "Atualização instalada! Reiniciando Open Speak...".to_string(),
                    percent: 100,
                },
            );

            app.restart();
        }
        Ok(None) => {
            if !silent_when_latest {
                let _ = app.emit(
                    "update-status",
                    UpdateStatusPayload {
                        status: "up-to-date".to_string(),
                        version: String::new(),
                        message: format!(
                            "Open Speak já está na versão mais recente (v{}).",
                            env!("CARGO_PKG_VERSION")
                        ),
                        percent: 0,
                    },
                );
            }
            Ok("up-to-date".to_string())
        }
        Err(err) => {
            let err_msg = format!("Falha ao verificar atualizações: {}", err);
            if !silent_when_latest {
                let _ = app.emit(
                    "update-status",
                    UpdateStatusPayload {
                        status: "error".to_string(),
                        version: String::new(),
                        message: err_msg.clone(),
                        percent: 0,
                    },
                );
            }
            Err(err_msg)
        }
    }
}

#[tauri::command]
async fn check_for_updates(app: AppHandle, silent: Option<bool>) -> Result<String, String> {
    run_auto_update(app, silent.unwrap_or(false)).await
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn main() {
    let initial_args: Vec<String> = std::env::args().collect();
    let initial_deep_link = extract_deep_link(&initial_args);

    tauri::Builder::default()
        .manage(PendingDeepLink(Mutex::new(initial_deep_link)))
        // Instância única + deep-link openspeak:// quando o app já está aberto
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(url) = extract_deep_link(&args) {
                if let Some(pending) = app.try_state::<PendingDeepLink>() {
                    if let Ok(mut guard) = pending.0.lock() {
                        *guard = Some(url.clone());
                    }
                }
                let _ = app.emit("deep-link", url);
            }
            show_main_window(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            set_global_shortcuts,
            check_for_updates,
            take_pending_deep_link
        ])
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Abrir Open Speak", true, None::<&str>)?;
            let mute_item = MenuItem::with_id(app, "mute", "Mutar / Desmutar Microfone", true, None::<&str>)?;
            let deafen_item = MenuItem::with_id(app, "deafen", "Silenciar / Ativar Áudio", true, None::<&str>)?;
            let update_item = MenuItem::with_id(app, "check-update", "Verificar Atualizações", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Sair do Open Speak", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[&show_item, &mute_item, &deafen_item, &update_item, &sep, &quit_item],
            )?;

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
                    "check-update" => {
                        let handle = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = run_auto_update(handle, false).await;
                        });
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
