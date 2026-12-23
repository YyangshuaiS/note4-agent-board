use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::Mutex;
use zectrix_sdk::{
    AudioClip, ConnectionRequestListener, Device, DisconnectReason, Event, ImageFormat, Key,
    KeyAction, OpenOptions, PlaybackEnd, RecordingEnd,
};

#[derive(Deserialize)]
struct CommandReq {
    id: u64,
    cmd: String,
    #[serde(default)]
    target: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    png_base64: Option<String>,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    pcm_base64: Option<String>,
    #[serde(default)]
    volume: Option<u8>,
}

#[derive(Serialize)]
struct PaletteOut {
    gray4: Vec<u8>,
    gray16: Vec<u8>,
}

#[derive(Default)]
struct State {
    device: Option<Arc<Device>>,
    session_gen: u64,
    listener_started: bool,
}

fn emit(out: &std::sync::Mutex<std::io::Stdout>, value: Value) {
    if let Ok(mut guard) = out.lock() {
        if let Ok(line) = serde_json::to_string(&value) {
            let _ = writeln!(guard, "{line}");
            let _ = guard.flush();
        }
    }
}

fn emit_ok(out: &std::sync::Mutex<std::io::Stdout>, id: u64, data: Value) {
    emit(out, json!({ "id": id, "ok": true, "data": data }));
}

fn emit_err(out: &std::sync::Mutex<std::io::Stdout>, id: u64, error: impl ToString) {
    emit(out, json!({ "id": id, "ok": false, "error": error.to_string() }));
}

fn device_info_json(device: &Device) -> Value {
    let pal = device.palette();
    json!({
        "id": device.summary.id,
        "name": device.summary.name,
        "address": device.summary.address,
        "busy": device.summary.busy,
        "palette": PaletteOut {
            gray4: pal.gray4.to_vec(),
            gray16: pal.gray16.to_vec(),
        }
    })
}

fn key_str(k: Key) -> &'static str {
    match k {
        Key::Up => "up",
        Key::Down => "down",
        Key::Confirm => "confirm",
    }
}

fn action_str(a: KeyAction) -> &'static str {
    match a {
        KeyAction::Short => "short",
        KeyAction::Long => "long",
    }
}

fn recording_end_str(r: RecordingEnd) -> &'static str {
    match r {
        RecordingEnd::Completed => "completed",
        RecordingEnd::Stopped => "stopped",
        RecordingEnd::Limit => "limit",
        RecordingEnd::Disconnected => "disconnected",
        RecordingEnd::Failed => "failed",
    }
}

fn disconnect_reason_str(r: DisconnectReason) -> &'static str {
    match r {
        DisconnectReason::Closed => "closed",
        DisconnectReason::DeviceExit => "device_exit",
        DisconnectReason::Timeout => "timeout",
        DisconnectReason::Network => "network",
        DisconnectReason::System => "system",
        DisconnectReason::Failed => "failed",
    }
}

fn playback_end_str(p: PlaybackEnd) -> &'static str {
    match p {
        PlaybackEnd::Completed => "completed",
        PlaybackEnd::Stopped => "stopped",
        PlaybackEnd::Interrupted => "interrupted",
        PlaybackEnd::Limit => "limit",
    }
}

fn spawn_event_loop(
    device: Arc<Device>,
    gen_id: u64,
    state: Arc<Mutex<State>>,
    out: Arc<std::sync::Mutex<std::io::Stdout>>,
) {
    tokio::spawn(async move {
        loop {
            match device.next_event().await {
                Ok(Some(Event::Key { key, action })) => {
                    if state.lock().await.session_gen != gen_id {
                        break;
                    }
                    emit(
                        &out,
                        json!({
                            "event": "key",
                            "session_gen": gen_id,
                            "key": key_str(key),
                            "action": action_str(action),
                        }),
                    );
                }
                Ok(Some(Event::RecordingStarted)) => {
                    if state.lock().await.session_gen != gen_id {
                        break;
                    }
                    emit(
                        &out,
                        json!({
                            "event": "record_start",
                            "session_gen": gen_id,
                        }),
                    );
                }
                Ok(Some(Event::RecordingFinished { audio, reason })) => {
                    if state.lock().await.session_gen != gen_id {
                        break;
                    }
                    let (pcm_b64, samples_len) = match audio {
                        Some(clip) => {
                            let mut bytes = Vec::with_capacity(clip.samples.len() * 2);
                            for s in &clip.samples {
                                bytes.extend_from_slice(&s.to_le_bytes());
                            }
                            (Some(B64.encode(bytes)), clip.samples.len())
                        }
                        None => (None, 0),
                    };
                    emit(
                        &out,
                        json!({
                            "event": "record_end",
                            "session_gen": gen_id,
                            "pcm_base64": pcm_b64,
                            "samples": samples_len,
                            "reason": recording_end_str(reason),
                        }),
                    );
                }
                Ok(Some(Event::Disconnected { reason })) => {
                    let is_current = {
                        let mut st = state.lock().await;
                        if st.session_gen == gen_id {
                            st.device = None;
                            true
                        } else {
                            false
                        }
                    };
                    if is_current {
                        emit(
                            &out,
                            json!({
                                "event": "disconnected",
                                "session_gen": gen_id,
                                "reason": disconnect_reason_str(reason),
                            }),
                        );
                    }
                    break;
                }
                Ok(None) => {
                    let is_current = {
                        let mut st = state.lock().await;
                        if st.session_gen == gen_id {
                            st.device = None;
                            true
                        } else {
                            false
                        }
                    };
                    if is_current {
                        emit(
                            &out,
                            json!({
                                "event": "disconnected",
                                "session_gen": gen_id,
                                "reason": "closed",
                            }),
                        );
                    }
                    break;
                }
                Err(err) => {
                    let is_current = {
                        let mut st = state.lock().await;
                        if st.session_gen == gen_id {
                            st.device = None;
                            true
                        } else {
                            false
                        }
                    };
                    if is_current {
                        emit(
                            &out,
                            json!({
                                "event": "disconnected",
                                "session_gen": gen_id,
                                "reason": format!("error: {err}"),
                            }),
                        );
                    }
                    break;
                }
            }
        }
    });
}

async fn handle_command(
    req: CommandReq,
    state: Arc<Mutex<State>>,
    out: Arc<std::sync::Mutex<std::io::Stdout>>,
) {
    match req.cmd.as_str() {
        "ping" => {
            emit_ok(&out, req.id, json!({ "pong": true }));
        }
        "connect" => {
            let prev = {
                let mut st = state.lock().await;
                st.session_gen += 1;
                st.device.take()
            };
            if let Some(old) = prev {
                let _ = old.close().await;
            }
            let opts = OpenOptions {
                target: req.target,
                client_name: Some(req.name.unwrap_or_else(|| "Claude Board".into())),
            };
            match Device::open(opts).await {
                Ok(dev) => {
                    let dev = Arc::new(dev);
                    let mut info = device_info_json(&dev);
                    let gen_id = {
                        let mut st = state.lock().await;
                        st.session_gen += 1;
                        st.device = Some(dev.clone());
                        st.session_gen
                    };
                    if let Some(obj) = info.as_object_mut() {
                        obj.insert("session_gen".to_string(), json!(gen_id));
                    }
                    spawn_event_loop(dev, gen_id, state, out.clone());
                    emit_ok(&out, req.id, info);
                }
                Err(e) => emit_err(&out, req.id, e),
            }
        }
        "palette" => {
            let dev = state.lock().await.device.clone();
            match dev {
                Some(d) => {
                    let pal = d.palette();
                    emit_ok(
                        &out,
                        req.id,
                        json!({
                            "gray4": pal.gray4.to_vec(),
                            "gray16": pal.gray16.to_vec(),
                        }),
                    );
                }
                None => emit_err(&out, req.id, "设备未连接"),
            }
        }
        "show" => {
            let dev = state.lock().await.device.clone();
            let Some(d) = dev else {
                emit_err(&out, req.id, "设备未连接");
                return;
            };
            let png_bytes = if let Some(path) = req.path {
                match std::fs::read(&path) {
                    Ok(b) => b,
                    Err(e) => {
                        emit_err(&out, req.id, format!("读取 PNG 失败: {e}"));
                        return;
                    }
                }
            } else if let Some(b64) = req.png_base64 {
                match B64.decode(b64.as_bytes()) {
                    Ok(b) => b,
                    Err(e) => {
                        emit_err(&out, req.id, format!("解码 PNG base64 失败: {e}"));
                        return;
                    }
                }
            } else {
                emit_err(&out, req.id, "缺少 path 或 png_base64");
                return;
            };

            let fmt_str = req.format.as_deref().unwrap_or("gray16");
            let fmt = match fmt_str {
                "mono" => ImageFormat::Mono,
                "gray4" => ImageFormat::Gray4,
                "gray16" => ImageFormat::Gray16,
                other => {
                    emit_err(&out, req.id, format!("不支持的图片格式: {other}"));
                    return;
                }
            };
            let len = png_bytes.len();
            match d.show_with_format(&png_bytes, fmt).await {
                Ok(()) => emit_ok(
                    &out,
                    req.id,
                    json!({ "ok": true, "bytes": len, "format": fmt_str }),
                ),
                Err(e) => emit_err(&out, req.id, e),
            }
        }
        "play" => {
            let dev = state.lock().await.device.clone();
            let Some(d) = dev else {
                emit_err(&out, req.id, "设备未连接");
                return;
            };
            let Some(b64) = req.pcm_base64 else {
                emit_err(&out, req.id, "缺少 pcm_base64");
                return;
            };
            let raw = match B64.decode(b64.as_bytes()) {
                Ok(b) => b,
                Err(e) => {
                    emit_err(&out, req.id, format!("解码 PCM base64 失败: {e}"));
                    return;
                }
            };
            if raw.len() % 2 != 0 {
                emit_err(&out, req.id, "PCM 字节长度必须为偶数");
                return;
            }
            let samples: Vec<i16> = raw
                .chunks_exact(2)
                .map(|c| i16::from_le_bytes([c[0], c[1]]))
                .collect();
            let ms = (samples.len() * 1000) / 16000;
            let clip = AudioClip { samples };
            let vol = req.volume.unwrap_or(80).min(100);
            match d.play(&clip, vol).await {
                Ok(end) => emit_ok(
                    &out,
                    req.id,
                    json!({ "end": playback_end_str(end), "ms": ms }),
                ),
                Err(e) => emit_err(&out, req.id, e),
            }
        }
        "stop" => {
            let dev = state.lock().await.device.clone();
            match dev {
                Some(d) => match d.stop().await {
                    Ok(()) => emit_ok(&out, req.id, json!({ "stopped": true })),
                    Err(e) => emit_err(&out, req.id, e),
                },
                None => emit_ok(&out, req.id, json!({ "stopped": false })),
            }
        }
        "status" => {
            let dev = state.lock().await.device.clone();
            let Some(d) = dev else {
                emit_err(&out, req.id, "设备未连接");
                return;
            };
            match d.status().await {
                Ok(st) => emit_ok(
                    &out,
                    req.id,
                    json!({
                        "battery": st.battery_percent,
                        "charging": st.charging,
                        "rssi": st.wifi_rssi_dbm,
                    }),
                ),
                Err(e) => emit_err(&out, req.id, e),
            }
        }
        "close" => {
            let dev = {
                let mut st = state.lock().await;
                st.session_gen += 1;
                st.device.take()
            };
            if let Some(d) = dev {
                let _ = d.close().await;
            }
            emit_ok(&out, req.id, json!({ "closed": true }));
        }
        "listen_requests" => {
            let already = {
                let st = state.lock().await;
                st.listener_started
            };
            if already {
                emit_ok(&out, req.id, json!({ "listening": true }));
                return;
            }
            match ConnectionRequestListener::bind().await {
                Ok(mut listener) => {
                    {
                        let mut st = state.lock().await;
                        st.listener_started = true;
                    }
                    let client_name = req.name.unwrap_or_else(|| "Claude Board".into());
                    let state_bg = state.clone();
                    let out_bg = out.clone();
                    tokio::spawn(async move {
                        loop {
                            match listener.next_request().await {
                                Ok(request) => {
                                    let has_active = state_bg.lock().await.device.is_some();
                                    if has_active {
                                        emit(
                                            &out_bg,
                                            json!({
                                                "event": "connection_request_ignored",
                                                "address": request.address.to_string(),
                                            }),
                                        );
                                        continue;
                                    }
                                    let addr = request.address.to_string();
                                    match request.accept(client_name.clone()).await {
                                        Ok(dev) => {
                                            let dev = Arc::new(dev);
                                            let mut info = device_info_json(&dev);
                                            let gen_id = {
                                                let mut st = state_bg.lock().await;
                                                st.session_gen += 1;
                                                st.device = Some(dev.clone());
                                                st.session_gen
                                            };
                                            if let Some(obj) = info.as_object_mut() {
                                                obj.insert("session_gen".to_string(), json!(gen_id));
                                            }
                                            spawn_event_loop(
                                                dev,
                                                gen_id,
                                                state_bg.clone(),
                                                out_bg.clone(),
                                            );
                                            emit(
                                                &out_bg,
                                                json!({
                                                    "event": "accepted",
                                                    "address": addr,
                                                    "session_gen": gen_id,
                                                    "device": info,
                                                }),
                                            );
                                        }
                                        Err(err) => {
                                            emit(
                                                &out_bg,
                                                json!({
                                                    "event": "accept_failed",
                                                    "address": addr,
                                                    "error": err.to_string(),
                                                }),
                                            );
                                        }
                                    }
                                }
                                Err(err) => {
                                    state_bg.lock().await.listener_started = false;
                                    emit(
                                        &out_bg,
                                        json!({
                                            "event": "listener_error",
                                            "error": err.to_string(),
                                        }),
                                    );
                                    break;
                                }
                            }
                        }
                        state_bg.lock().await.listener_started = false;
                    });
                    emit_ok(&out, req.id, json!({ "listening": true, "port": 32343 }));
                }
                Err(e) => emit_err(&out, req.id, e),
            }
        }
        other => emit_err(&out, req.id, format!("未知命令: {other}")),
    }
}

#[tokio::main]
async fn main() {
    let state = Arc::new(Mutex::new(State::default()));
    let out = Arc::new(std::sync::Mutex::new(std::io::stdout()));
    emit(&out, json!({ "event": "ready", "sdk_version": "0.2.0" }));

    let stdin = tokio::io::stdin();
    let mut lines = BufReader::new(stdin).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<CommandReq>(trimmed) {
            Ok(req) => {
                let state_c = state.clone();
                let out_c = out.clone();
                tokio::spawn(async move {
                    handle_command(req, state_c, out_c).await;
                });
            }
            Err(e) => {
                emit(
                    &out,
                    json!({ "event": "protocol_error", "error": e.to_string() }),
                );
            }
        }
    }

    // stdin 关闭时尽力释放设备
    let dev = state.lock().await.device.take();
    if let Some(d) = dev {
        let _ = d.close().await;
    }
}
