pub mod dsp;
pub mod params;
pub mod pitch_telemetry;
pub mod wasapi_engine;

use std::sync::Mutex;

use params::{AudioDeviceList, MonitorParams, MonitorStatus, NativePitchTelemetryFrame, PitchTelemetryConfig};
use tauri::ipc::Channel;
use wasapi_engine::NativeAudioEngine;

pub struct AudioMonitorState(pub Mutex<NativeAudioEngine>);

impl AudioMonitorState {
    pub fn new() -> Self {
        Self(Mutex::new(NativeAudioEngine::new()))
    }
}

#[tauri::command]
pub fn mic_monitor_list_devices() -> Result<AudioDeviceList, String> {
    NativeAudioEngine::list_devices()
}

#[tauri::command]
pub fn mic_monitor_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AudioMonitorState>,
    input_hint: Option<String>,
    output_hint: Option<String>,
    capture_mode: Option<String>,
    exclusive_capture: Option<bool>,
    params: Option<MonitorParams>,
) -> Result<MonitorStatus, String> {
    let mut engine = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(p) = params {
        engine.update_params(p);
    }
    engine.start(
        input_hint,
        output_hint,
        capture_mode,
        exclusive_capture.unwrap_or(false),
        Some(app),
    )
}

#[tauri::command]
pub fn mic_monitor_stop(state: tauri::State<'_, AudioMonitorState>) -> Result<MonitorStatus, String> {
    let mut engine = state.0.lock().map_err(|e| e.to_string())?;
    engine.stop();
    Ok(engine.status())
}

#[tauri::command]
pub fn mic_monitor_set_params(
    state: tauri::State<'_, AudioMonitorState>,
    params: MonitorParams,
) -> Result<(), String> {
    let engine = state.0.lock().map_err(|e| e.to_string())?;
    engine.update_params(params);
    Ok(())
}

#[tauri::command]
pub fn mic_monitor_status(
    state: tauri::State<'_, AudioMonitorState>,
) -> Result<MonitorStatus, String> {
    let engine = state.0.lock().map_err(|e| e.to_string())?;
    Ok(engine.status())
}

#[tauri::command]
pub fn mic_monitor_subscribe_pitch_telemetry(
    state: tauri::State<'_, AudioMonitorState>,
    config: PitchTelemetryConfig,
    on_frame: Channel<NativePitchTelemetryFrame>,
) -> Result<(), String> {
    let engine = state.0.lock().map_err(|e| e.to_string())?;
    engine.set_pitch_telemetry(config, Some(on_frame));
    Ok(())
}

#[tauri::command]
pub fn mic_monitor_set_pitch_telemetry(
    state: tauri::State<'_, AudioMonitorState>,
    config: PitchTelemetryConfig,
) -> Result<(), String> {
    let engine = state.0.lock().map_err(|e| e.to_string())?;
    engine.set_pitch_telemetry(config, None);
    Ok(())
}

#[tauri::command]
pub fn mic_monitor_drain_pitch_frames(
    state: tauri::State<'_, AudioMonitorState>,
) -> Result<Vec<NativePitchTelemetryFrame>, String> {
    let engine = state.0.lock().map_err(|e| e.to_string())?;
    Ok(engine.drain_pitch_frames())
}