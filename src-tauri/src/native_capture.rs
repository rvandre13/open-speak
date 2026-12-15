use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::ipc::{Channel, InvokeResponseBody};

#[derive(Clone, Serialize)]
pub struct CaptureSourceInfo {
    pub id: u32,
    pub kind: String, // "monitor" | "window"
    pub title: String,
    pub app_name: String,
    pub pid: u32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
    pub thumbnail: String, // data:image/jpeg;base64,...
}

#[derive(Clone, Copy)]
pub struct CaptureQualityConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

pub struct ActiveCaptureSession {
    pub stop_flag: Arc<AtomicBool>,
    pub quality: Arc<Mutex<CaptureQualityConfig>>,
}

#[derive(Default)]
pub struct NativeCaptureState(pub Mutex<Option<ActiveCaptureSession>>);

impl NativeCaptureState {
    pub fn stop_active(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(session) = guard.take() {
                session.stop_flag.store(true, Ordering::Relaxed);
            }
        }
    }

    pub fn update_quality(&self, width: u32, height: u32, fps: u32) -> bool {
        if let Ok(guard) = self.0.lock() {
            if let Some(session) = guard.as_ref() {
                if let Ok(mut q) = session.quality.lock() {
                    q.width = width.clamp(320, 1920);
                    q.height = height.clamp(180, 1080);
                    q.fps = fps.clamp(5, 60);
                    return true;
                }
            }
        }
        false
    }
}

/// Redimensionamento rápido RGBA mantendo a proporção dentro de (max_w, max_h),
/// garantindo dimensões pares (exigência ideal de encoders H.264/VP9).
#[cfg(target_os = "windows")]
fn resize_rgba_fit(src: &[u8], src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (Vec<u8>, u32, u32) {
    if src_w == 0 || src_h == 0 || src.len() < (src_w as usize * src_h as usize * 4) {
        return (Vec::new(), 0, 0);
    }

    let scale = (max_w as f64 / src_w as f64)
        .min(max_h as f64 / src_h as f64)
        .min(1.0);

    let mut dst_w = ((src_w as f64 * scale).round() as u32).max(2);
    let mut dst_h = ((src_h as f64 * scale).round() as u32).max(2);
    dst_w &= !1;
    dst_h &= !1;
    if dst_w < 2 {
        dst_w = 2;
    }
    if dst_h < 2 {
        dst_h = 2;
    }

    if dst_w == src_w && dst_h == src_h {
        let len = (src_w as usize) * (src_h as usize) * 4;
        return (src[..len].to_vec(), src_w, src_h);
    }

    let mut dst = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    let x_ratio = ((src_w as u64) << 16) / (dst_w as u64);
    let y_ratio = ((src_h as u64) << 16) / (dst_h as u64);
    let src_stride = (src_w as usize) * 4;
    let dst_stride = (dst_w as usize) * 4;

    for y in 0..(dst_h as usize) {
        let sy = (((y as u64) * y_ratio) >> 16).min((src_h - 1) as u64) as usize;
        let src_row = sy * src_stride;
        let dst_row = y * dst_stride;
        for x in 0..(dst_w as usize) {
            let sx = (((x as u64) * x_ratio) >> 16).min((src_w - 1) as u64) as usize;
            let si = src_row + sx * 4;
            let di = dst_row + x * 4;
            dst[di] = src[si];
            dst[di + 1] = src[si + 1];
            dst[di + 2] = src[si + 2];
            dst[di + 3] = 255;
        }
    }

    (dst, dst_w, dst_h)
}

#[cfg(target_os = "windows")]
fn encode_rgba_jpeg(rgba: &[u8], width: u32, height: u32, quality: u8) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 || width > u16::MAX as u32 || height > u16::MAX as u32 {
        return Err("Dimensões inválidas para codificação JPEG.".to_string());
    }
    let mut out = Vec::with_capacity(64 * 1024);
    let encoder = jpeg_encoder::Encoder::new(&mut out, quality);
    encoder
        .encode(rgba, width as u16, height as u16, jpeg_encoder::ColorType::Rgba)
        .map_err(|e| format!("Falha ao codificar JPEG: {:?}", e))?;
    Ok(out)
}

#[cfg(target_os = "windows")]
fn make_thumbnail_data_url(rgba: &[u8], w: u32, h: u32) -> String {
    use base64::Engine as _;
    let (thumb, tw, th) = resize_rgba_fit(rgba, w, h, 320, 180);
    if thumb.is_empty() {
        return String::new();
    }
    match encode_rgba_jpeg(&thumb, tw, th, 70) {
        Ok(jpg) => format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(jpg)
        ),
        Err(_) => String::new(),
    }
}

#[cfg(target_os = "windows")]
pub fn list_sources_blocking() -> Result<Vec<CaptureSourceInfo>, String> {
    use xcap::{Monitor, Window};

    let mut results: Vec<CaptureSourceInfo> = Vec::new();
    let self_pid = std::process::id();

    if let Ok(monitors) = Monitor::all() {
        for (idx, mon) in monitors.into_iter().enumerate() {
            let id = mon.id().unwrap_or(idx as u32);
            let width = mon.width().unwrap_or(1920);
            let height = mon.height().unwrap_or(1080);
            let is_primary = mon.is_primary().unwrap_or(idx == 0);
            let friendly = mon
                .friendly_name()
                .ok()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| mon.name().ok().filter(|s| !s.trim().is_empty()))
                .unwrap_or_else(|| format!("Monitor {}", idx + 1));

            let title = if is_primary {
                format!("Tela {} (Principal)", idx + 1)
            } else {
                format!("Tela {}", idx + 1)
            };

            let thumbnail = match mon.capture_image() {
                Ok(img) => make_thumbnail_data_url(img.as_raw(), img.width(), img.height()),
                Err(_) => String::new(),
            };

            results.push(CaptureSourceInfo {
                id,
                kind: "monitor".to_string(),
                title,
                app_name: format!("{} ({}×{})", friendly, width, height),
                pid: 0,
                width,
                height,
                is_primary,
                thumbnail,
            });
        }
    }

    if let Ok(windows) = Window::all() {
        for win in windows {
            if win.is_minimized().unwrap_or(false) {
                continue;
            }
            let pid = win.pid().unwrap_or(0);
            if pid == 0 || pid == self_pid {
                continue;
            }
            let title = win.title().unwrap_or_default().trim().to_string();
            if title.is_empty() {
                continue;
            }
            let lower_title = title.to_lowercase();
            if lower_title == "program manager"
                || lower_title == "windows input experience"
                || lower_title == "microsoft text input application"
                || lower_title == "settings"
                || lower_title == "ricardinho speak"
            {
                continue;
            }
            let width = win.width().unwrap_or(0);
            let height = win.height().unwrap_or(0);
            if width < 160 || height < 100 {
                continue;
            }
            let id = match win.id() {
                Ok(v) => v,
                Err(_) => continue,
            };
            let app_name = win.app_name().unwrap_or_default().trim().to_string();

            let thumbnail = match win.capture_image() {
                Ok(img) => make_thumbnail_data_url(img.as_raw(), img.width(), img.height()),
                Err(_) => String::new(),
            };
            if thumbnail.is_empty() {
                continue;
            }

            results.push(CaptureSourceInfo {
                id,
                kind: "window".to_string(),
                title,
                app_name: if app_name.is_empty() {
                    format!("{}×{}", width, height)
                } else {
                    app_name
                },
                pid,
                width,
                height,
                is_primary: false,
                thumbnail,
            });
        }
    }

    Ok(results)
}

#[cfg(not(target_os = "windows"))]
pub fn list_sources_blocking() -> Result<Vec<CaptureSourceInfo>, String> {
    Ok(Vec::new())
}

#[cfg(target_os = "windows")]
fn run_wasapi_loopback_thread(
    stop_flag: Arc<AtomicBool>,
    target_pid: u32,
    include_tree: bool,
    on_audio: Channel<InvokeResponseBody>,
) {
    use wasapi::{initialize_mta, AudioClient, Direction, SampleType, StreamMode, WaveFormat};

    let _ = initialize_mta();

    let mut audio_client = match AudioClient::new_application_loopback_client(target_pid, include_tree) {
        Ok(c) => c,
        Err(_) => {
            // Fallback: se modo de app específico falhar, tenta excluir o próprio Ricardinho Speak (sem eco da call)
            if include_tree {
                match AudioClient::new_application_loopback_client(std::process::id(), false) {
                    Ok(c) => c,
                    Err(_) => return,
                }
            } else {
                return;
            }
        }
    };

    let desired_format = WaveFormat::new(32, 32, SampleType::Float, 48_000, 2, None);
    let stream_mode = StreamMode::EventsShared {
        autoconvert: true,
        buffer_duration_hns: 200_000, // 20 ms
    };

    if audio_client
        .initialize_client(&desired_format, Direction::Capture, stream_mode, None)
        .is_err()
    {
        return;
    }

    let event_handle = match audio_client.set_get_eventhandle() {
        Ok(h) => h,
        Err(_) => return,
    };

    let capture_client = match audio_client.get_audiocaptureclient() {
        Ok(c) => c,
        Err(_) => return,
    };

    if audio_client.start_stream().is_err() {
        return;
    }

    let block_align: usize = 2 * 4; // stereo * f32 (8 bytes por frame)
    let mut raw_buf = vec![0u8; 4096 * block_align];

    while !stop_flag.load(Ordering::Relaxed) {
        let _ = event_handle.wait_for_event(50);
        if stop_flag.load(Ordering::Relaxed) {
            break;
        }
        loop {
            match capture_client.read_from_device(&mut raw_buf) {
                Ok((frames_read, info)) => {
                    if frames_read == 0 {
                        break;
                    }
                    let byte_count = (frames_read as usize) * block_align;
                    if byte_count > raw_buf.len() {
                        break;
                    }
                    let payload = if info.flags.silent {
                        vec![0u8; byte_count]
                    } else {
                        raw_buf[..byte_count].to_vec()
                    };
                    if on_audio.send(InvokeResponseBody::Raw(payload)).is_err() {
                        stop_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }

    let _ = audio_client.stop_stream();
}

#[cfg(target_os = "windows")]
fn run_video_capture_thread(
    stop_flag: Arc<AtomicBool>,
    quality: Arc<Mutex<CaptureQualityConfig>>,
    kind: String,
    source_id: u32,
    on_video: Channel<InvokeResponseBody>,
) {
    use std::time::{Duration, Instant};
    use xcap::{Monitor, Window};

    // Para monitores, tenta primeiro o VideoRecorder (Windows Graphics Capture acelerado por GPU)
    if kind == "monitor" {
        if let Ok(monitors) = Monitor::all() {
            if let Some(mon) = monitors.into_iter().find(|m| m.id().ok() == Some(source_id)) {
                if let Ok((recorder, rx)) = mon.video_recorder() {
                    if recorder.start().is_ok() {
                        let mut last_sent = Instant::now() - Duration::from_secs(1);
                        while !stop_flag.load(Ordering::Relaxed) {
                            let cfg = quality
                                .lock()
                                .map(|g| *g)
                                .unwrap_or(CaptureQualityConfig {
                                    width: 1280,
                                    height: 720,
                                    fps: 30,
                                });
                            let min_interval = Duration::from_micros((1_000_000 / cfg.fps.max(5)) as u64);

                            match rx.recv_timeout(Duration::from_millis(80)) {
                                Ok(mut frame) => {
                                    // Drena frames mais antigos para manter latência zero
                                    while let Ok(newer) = rx.try_recv() {
                                        frame = newer;
                                    }
                                    let now = Instant::now();
                                    if now.duration_since(last_sent) < min_interval {
                                        continue;
                                    }
                                    last_sent = now;

                                    if frame.raw.is_empty() || frame.width == 0 || frame.height == 0 {
                                        continue;
                                    }
                                    let (resized, rw, rh) = resize_rgba_fit(
                                        &frame.raw,
                                        frame.width,
                                        frame.height,
                                        cfg.width,
                                        cfg.height,
                                    );
                                    if resized.is_empty() {
                                        continue;
                                    }
                                    let jpg_q = if cfg.width >= 1920 { 76 } else { 82 };
                                    if let Ok(jpg) = encode_rgba_jpeg(&resized, rw, rh, jpg_q) {
                                        if on_video.send(InvokeResponseBody::Raw(jpg)).is_err() {
                                            stop_flag.store(true, Ordering::Relaxed);
                                            break;
                                        }
                                    }
                                }
                                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        }
                        let _ = recorder.stop();
                        return;
                    }
                }
            }
        }
    }

    // Fallback para monitores ou captura direta de Janela / Aplicativo específico
    let mut cached_window: Option<Window> = None;
    let mut cached_monitor: Option<Monitor> = None;
    let mut fail_streak: u32 = 0;

    while !stop_flag.load(Ordering::Relaxed) {
        let frame_start = Instant::now();
        let cfg = quality
            .lock()
            .map(|g| *g)
            .unwrap_or(CaptureQualityConfig {
                width: 1280,
                height: 720,
                fps: 30,
            });
        let frame_budget = Duration::from_micros((1_000_000 / cfg.fps.max(5)) as u64);

        let captured = if kind == "monitor" {
            if cached_monitor.is_none() {
                cached_monitor = Monitor::all()
                    .ok()
                    .and_then(|list| list.into_iter().find(|m| m.id().ok() == Some(source_id)));
            }
            cached_monitor.as_ref().and_then(|m| m.capture_image().ok())
        } else {
            if cached_window.is_none() {
                cached_window = Window::all()
                    .ok()
                    .and_then(|list| list.into_iter().find(|w| w.id().ok() == Some(source_id)));
            }
            cached_window.as_ref().and_then(|w| w.capture_image().ok())
        };

        if let Some(img) = captured {
            fail_streak = 0;
            let (resized, rw, rh) =
                resize_rgba_fit(img.as_raw(), img.width(), img.height(), cfg.width, cfg.height);
            if !resized.is_empty() {
                let jpg_q = if cfg.width >= 1920 { 76 } else { 82 };
                if let Ok(jpg) = encode_rgba_jpeg(&resized, rw, rh, jpg_q) {
                    if on_video.send(InvokeResponseBody::Raw(jpg)).is_err() {
                        stop_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                }
            }
        } else {
            fail_streak += 1;
            if fail_streak >= 10 {
                // Re-procura a janela/monitor caso tenha sido recriada ou restaurada
                cached_window = None;
                cached_monitor = None;
                fail_streak = 0;
            }
        }

        let elapsed = frame_start.elapsed();
        if elapsed < frame_budget {
            std::thread::sleep(frame_budget - elapsed);
        }
    }
}

#[cfg(target_os = "windows")]
pub fn start_capture_session(
    state: &NativeCaptureState,
    kind: String,
    source_id: u32,
    width: u32,
    height: u32,
    fps: u32,
    capture_audio: bool,
    target_pid: u32,
    on_video: Channel<InvokeResponseBody>,
    on_audio: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    state.stop_active();

    let stop_flag = Arc::new(AtomicBool::new(false));
    let quality = Arc::new(Mutex::new(CaptureQualityConfig {
        width: width.clamp(320, 1920),
        height: height.clamp(180, 1080),
        fps: fps.clamp(5, 60),
    }));

    if let Ok(mut guard) = state.0.lock() {
        *guard = Some(ActiveCaptureSession {
            stop_flag: Arc::clone(&stop_flag),
            quality: Arc::clone(&quality),
        });
    }

    let video_stop = Arc::clone(&stop_flag);
    let video_quality = Arc::clone(&quality);
    let kind_for_video = kind.clone();
    std::thread::spawn(move || {
        run_video_capture_thread(video_stop, video_quality, kind_for_video, source_id, on_video);
    });

    if capture_audio {
        let audio_stop = Arc::clone(&stop_flag);
        // Se for janela de jogo/app específico -> captura SÓ aquele aplicativo (INCLUDE_TARGET_PROCESS_TREE).
        // Se for tela inteira -> captura todo o PC EXCLUINDO o Ricardinho Speak (EXCLUDE_TARGET_PROCESS_TREE -> ZERO eco da call!).
        let (audio_pid, include_tree) = if kind == "window" && target_pid > 0 {
            (target_pid, true)
        } else {
            (std::process::id(), false)
        };
        std::thread::spawn(move || {
            run_wasapi_loopback_thread(audio_stop, audio_pid, include_tree, on_audio);
        });
    }

    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn start_capture_session(
    _state: &NativeCaptureState,
    _kind: String,
    _source_id: u32,
    _width: u32,
    _height: u32,
    _fps: u32,
    _capture_audio: bool,
    _target_pid: u32,
    _on_video: Channel<InvokeResponseBody>,
    _on_audio: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    Err("Captura nativa disponível apenas no Windows Desktop.".to_string())
}
