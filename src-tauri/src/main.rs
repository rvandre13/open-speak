#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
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
struct SystemTelemetry {
    cpu_percent: f32,
    ram_percent: u32,
    ram_used_mb: u64,
    ram_total_mb: u64,
}

#[derive(Clone, Copy)]
struct CpuSample {
    idle: u64,
    kernel: u64,
    user: u64,
}

struct CpuMonitorState(Mutex<Option<CpuSample>>);

#[derive(Clone, Serialize)]
struct UpdateStatusPayload {
    status: String,
    version: String,
    message: String,
    percent: u8,
}

struct PendingDeepLink(Mutex<Option<String>>);

#[cfg(target_os = "windows")]
#[link(name = "user32")]
extern "system" {
    fn GetAsyncKeyState(vkey: i32) -> i16;
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct FileTime {
    low: u32,
    high: u32,
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct MemoryStatusEx {
    dw_length: u32,
    dw_memory_load: u32,
    ull_total_phys: u64,
    ull_avail_phys: u64,
    ull_total_page_file: u64,
    ull_avail_page_file: u64,
    ull_total_virtual: u64,
    ull_avail_virtual: u64,
    ull_avail_extended_virtual: u64,
}

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
extern "system" {
    fn GetSystemTimes(
        lp_idle_time: *mut FileTime,
        lp_kernel_time: *mut FileTime,
        lp_user_time: *mut FileTime,
    ) -> i32;
    fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
}

#[cfg(target_os = "windows")]
fn read_windows_telemetry(prev: &mut Option<CpuSample>) -> SystemTelemetry {
    let mut cpu_percent: f32 = 0.0;
    let mut idle_ft = FileTime { low: 0, high: 0 };
    let mut kernel_ft = FileTime { low: 0, high: 0 };
    let mut user_ft = FileTime { low: 0, high: 0 };

    if unsafe { GetSystemTimes(&mut idle_ft, &mut kernel_ft, &mut user_ft) } != 0 {
        let cur = CpuSample {
            idle: ((idle_ft.high as u64) << 32) | (idle_ft.low as u64),
            kernel: ((kernel_ft.high as u64) << 32) | (kernel_ft.low as u64),
            user: ((user_ft.high as u64) << 32) | (user_ft.low as u64),
        };
        if let Some(last) = *prev {
            let d_idle = cur.idle.saturating_sub(last.idle);
            let d_kernel = cur.kernel.saturating_sub(last.kernel);
            let d_user = cur.user.saturating_sub(last.user);
            let d_total = d_kernel.saturating_add(d_user);
            if d_total > 0 {
                let d_busy = d_total.saturating_sub(d_idle);
                cpu_percent = ((d_busy as f64 / d_total as f64) * 100.0).clamp(0.0, 100.0) as f32;
            }
        }
        *prev = Some(cur);
    }

    let mut mem = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };

    let mut ram_percent: u32 = 0;
    let mut ram_used_mb: u64 = 0;
    let mut ram_total_mb: u64 = 0;

    if unsafe { GlobalMemoryStatusEx(&mut mem) } != 0 {
        ram_percent = mem.dw_memory_load;
        ram_total_mb = mem.ull_total_phys / (1024 * 1024);
        let used_bytes = mem.ull_total_phys.saturating_sub(mem.ull_avail_phys);
        ram_used_mb = used_bytes / (1024 * 1024);
    }

    SystemTelemetry {
        cpu_percent,
        ram_percent,
        ram_used_mb,
        ram_total_mb,
    }
}

#[cfg(not(target_os = "windows"))]
fn read_windows_telemetry(_prev: &mut Option<CpuSample>) -> SystemTelemetry {
    SystemTelemetry {
        cpu_percent: 0.0,
        ram_percent: 0,
        ram_used_mb: 0,
        ram_total_mb: 0,
    }
}

#[tauri::command]
fn get_system_telemetry(cpu_state: State<'_, CpuMonitorState>) -> SystemTelemetry {
    if let Ok(mut guard) = cpu_state.0.lock() {
        return read_windows_telemetry(&mut guard);
    }
    SystemTelemetry {
        cpu_percent: 0.0,
        ram_percent: 0,
        ram_used_mb: 0,
        ram_total_mb: 0,
    }
}

#[cfg(target_os = "windows")]
fn is_vkey_down(vkey: i32) -> bool {
    unsafe { (GetAsyncKeyState(vkey) as u16 & 0x8000) != 0 }
}

#[cfg(not(target_os = "windows"))]
fn is_vkey_down(_vkey: i32) -> bool {
    false
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct MouseBind {
    vkey: i32,
    ctrl: bool,
    alt: bool,
    shift: bool,
}

#[derive(Default, Clone)]
struct MouseShortcutConfig {
    version: u64,
    ptt: Option<MouseBind>,
    mute: Option<MouseBind>,
    deafen: Option<MouseBind>,
}

struct MouseShortcutsState(Arc<Mutex<MouseShortcutConfig>>);

fn parse_mouse_shortcut(raw: &str) -> Option<MouseBind> {
    let mut vkey: Option<i32> = None;
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;

    for part in raw.split('+').map(|p| p.trim()).filter(|p| !p.is_empty()) {
        match part {
            "Ctrl" | "Control" => ctrl = true,
            "Alt" => alt = true,
            "Shift" => shift = true,
            "Mouse3" => vkey = Some(0x04), // VK_MBUTTON
            "Mouse4" => vkey = Some(0x05), // VK_XBUTTON1
            "Mouse5" => vkey = Some(0x06), // VK_XBUTTON2
            _ => return None,
        }
    }

    vkey.map(|vk| MouseBind {
        vkey: vk,
        ctrl,
        alt,
        shift,
    })
}

fn is_mouse_bind_active(bind: MouseBind) -> bool {
    if !is_vkey_down(bind.vkey) {
        return false;
    }
    if bind.ctrl && !is_vkey_down(0x11) {
        return false;
    }
    if bind.alt && !is_vkey_down(0x12) {
        return false;
    }
    if bind.shift && !is_vkey_down(0x10) {
        return false;
    }
    true
}

fn start_mouse_shortcut_watcher(app: AppHandle, shared: Arc<Mutex<MouseShortcutConfig>>) {
    std::thread::spawn(move || {
        let mut last_version: u64 = 0;
        let mut ptt_was_down = false;
        let mut mute_was_down = false;
        let mut deafen_was_down = false;

        loop {
            let cfg = match shared.lock() {
                Ok(guard) => guard.clone(),
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
            };

            if cfg.version != last_version {
                last_version = cfg.version;
                // Evita disparo acidental enquanto o usuário ainda está soltando o botão que acabou de bindar
                mute_was_down = cfg.mute.map(is_mouse_bind_active).unwrap_or(false);
                deafen_was_down = cfg.deafen.map(is_mouse_bind_active).unwrap_or(false);
                if cfg.ptt.is_none() && ptt_was_down {
                    ptt_was_down = false;
                    let _ = app.emit("global-ptt", PttPayload { pressed: false });
                }
            }

            let any_active = cfg.ptt.is_some() || cfg.mute.is_some() || cfg.deafen.is_some();
            if !any_active {
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }

            if let Some(bind) = cfg.ptt {
                let down = is_mouse_bind_active(bind);
                if down != ptt_was_down {
                    ptt_was_down = down;
                    let _ = app.emit("global-ptt", PttPayload { pressed: down });
                }
            }

            if let Some(bind) = cfg.mute {
                let down = is_mouse_bind_active(bind);
                if down && !mute_was_down {
                    let _ = app.emit("global-toggle-mute", ());
                }
                mute_was_down = down;
            }

            if let Some(bind) = cfg.deafen {
                let down = is_mouse_bind_active(bind);
                if down && !deafen_was_down {
                    let _ = app.emit("global-toggle-deafen", ());
                }
                deafen_was_down = down;
            }

            std::thread::sleep(Duration::from_millis(15));
        }
    });
}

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
    mouse_state: State<'_, MouseShortcutsState>,
    ptt_enabled: bool,
    ptt_shortcut: String,
    mute_shortcut: String,
    deafen_shortcut: String,
) -> Result<GlobalShortcutsResult, String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut mouse_cfg = MouseShortcutConfig::default();
    let mut result = GlobalShortcutsResult {
        ptt: false,
        mute: false,
        deafen: false,
    };

    if ptt_enabled && !ptt_shortcut.trim().is_empty() {
        if let Some(mbind) = parse_mouse_shortcut(&ptt_shortcut) {
            mouse_cfg.ptt = Some(mbind);
            result.ptt = true;
        } else {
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
    }

    if !mute_shortcut.trim().is_empty() {
        if let Some(mbind) = parse_mouse_shortcut(&mute_shortcut) {
            mouse_cfg.mute = Some(mbind);
            result.mute = true;
        } else {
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
    }

    if !deafen_shortcut.trim().is_empty() {
        if let Some(mbind) = parse_mouse_shortcut(&deafen_shortcut) {
            mouse_cfg.deafen = Some(mbind);
            result.deafen = true;
        } else {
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
    }

    if let Ok(mut guard) = mouse_state.0.lock() {
        mouse_cfg.version = guard.version.wrapping_add(1);
        *guard = mouse_cfg;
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
    let mouse_shortcuts = Arc::new(Mutex::new(MouseShortcutConfig::default()));

    tauri::Builder::default()
        .manage(PendingDeepLink(Mutex::new(initial_deep_link)))
        .manage(MouseShortcutsState(Arc::clone(&mouse_shortcuts)))
        .manage(CpuMonitorState(Mutex::new(None)))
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
            get_system_telemetry,
            check_for_updates,
            take_pending_deep_link
        ])
        .setup(move |app| {
            start_mouse_shortcut_watcher(app.handle().clone(), Arc::clone(&mouse_shortcuts));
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
