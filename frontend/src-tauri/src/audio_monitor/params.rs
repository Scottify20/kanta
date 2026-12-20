use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub label: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceList {
    pub inputs: Vec<AudioDeviceInfo>,
    pub outputs: Vec<AudioDeviceInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorStatus {
    pub supported: bool,
    pub running: bool,
    pub input_label: String,
    pub output_label: String,
    pub sample_rate: u32,
    pub capture_period_frames: u32,
    pub render_period_frames: u32,
    pub estimated_roundtrip_ms: f32,
    pub low_latency_shared: bool,
    #[serde(default)]
    pub exclusive_capture: bool,
    #[serde(default)]
    pub input_channels: u16,
    #[serde(default)]
    pub underruns: u32,
    #[serde(default)]
    pub overruns: u32,
    #[serde(default)]
    pub peak_level: f32,
    #[serde(default)]
    pub drift_ppm: i32,
    #[serde(default)]
    pub gate_open: bool,
    pub error: Option<String>,
}

impl Default for MonitorStatus {
    fn default() -> Self {
        Self {
            supported: cfg!(windows),
            running: false,
            input_label: String::new(),
            output_label: String::new(),
            sample_rate: 0,
            capture_period_frames: 0,
            render_period_frames: 0,
            estimated_roundtrip_ms: 0.0,
            low_latency_shared: false,
            exclusive_capture: false,
            input_channels: 0,
            underruns: 0,
            overruns: 0,
            peak_level: 0.0,
            drift_ppm: 0,
            gate_open: true,
            error: None,
        }
    }
}

/// Lock-free DSP parameter snapshot mirrored from Angular's MicPitchService + VoiceFxEngineService.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorParams {
    // Master monitor & gain staging
    pub monitor_enabled: bool,
    pub monitor_volume: f32,
    pub input_trim_db: f32,
    pub mix_match_db: f32,
    /// Capture channel routing for multi-channel USB interfaces: 0 = Sum all, 1 = Ch 1 (Left), 2 = Ch 2 (Right)
    #[serde(default)]
    pub input_channel_mode: u8,

    // Calibrated pre-FX EQ & leveler
    pub cal_eq_enabled: bool,
    pub cal_low_eq_db: f32,
    pub cal_presence_eq_db: f32,
    pub cal_air_eq_db: f32,
    pub cal_leveler_enabled: bool,
    pub cal_leveler_threshold_db: f32,
    pub cal_leveler_ratio: f32,
    pub cal_leveler_makeup_db: f32,

    // Noise gate
    pub noise_gate_enabled: bool,
    pub gate_threshold_db: f32,

    // Voice FX master & live levels (0.0 .. 1.0, pan -0.85 .. +0.85)
    pub fx_master_enabled: bool,
    pub comp_level: f32,
    pub brightness_shelf_db: f32,
    pub sibilance_dip_db: f32,
    pub filter_level: f32,
    pub grit_level: f32,
    pub pan: f32,
    pub chorus_level: f32,
    pub width_level: f32,
    pub delay_level: f32,
    pub delay_ms: f32,
    pub reverb_level: f32,
    /// 0 = small, 1 = medium, 2 = large
    pub reverb_size: u8,
    /// 0 = dark, 1 = neutral, 2 = bright
    pub reverb_tone: u8,
}

impl Default for MonitorParams {
    fn default() -> Self {
        Self {
            monitor_enabled: false,
            monitor_volume: 1.0,
            input_trim_db: -8.0,
            mix_match_db: 0.0,
            input_channel_mode: 0,

            cal_eq_enabled: false,
            cal_low_eq_db: 0.0,
            cal_presence_eq_db: 0.0,
            cal_air_eq_db: 0.0,
            cal_leveler_enabled: false,
            cal_leveler_threshold_db: -17.0,
            cal_leveler_ratio: 1.8,
            cal_leveler_makeup_db: 0.4,

            noise_gate_enabled: false,
            gate_threshold_db: -54.0,

            fx_master_enabled: true,
            comp_level: 0.0,
            brightness_shelf_db: 0.0,
            sibilance_dip_db: 0.0,
            filter_level: 0.0,
            grit_level: 0.0,
            pan: 0.0,
            chorus_level: 0.0,
            width_level: 0.0,
            delay_level: 0.0,
            delay_ms: 260.0,
            reverb_level: 0.0,
            reverb_size: 1,
            reverb_tone: 1,
        }
    }
}

/// Lock-free pitch + HNR telemetry frame emitted at ~50 Hz by the companion analysis thread.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePitchTelemetryFrame {
    pub seq: u64,
    pub timestamp_ms: f64,
    pub capture_latency_ms: f32,
    pub f0_hz: f32,
    pub midi_note: Option<f32>,
    pub clarity: f32,
    pub rms_db: f32,
    pub peak: f32,
    pub hnr_db: f32,
    pub vocal_band_ratio: f32,
    pub voiced: bool,
}

/// Runtime toggle and optional singer vocal-range soft prior for native pitch tracking.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PitchTelemetryConfig {
    pub enabled: bool,
    pub min_midi: Option<f32>,
    pub max_midi: Option<f32>,
}

impl Default for PitchTelemetryConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            min_midi: None,
            max_midi: None,
        }
    }
}