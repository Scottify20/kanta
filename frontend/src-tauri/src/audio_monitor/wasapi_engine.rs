use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering},
    Arc, Condvar, Mutex,
};
use std::thread::JoinHandle;

use arc_swap::ArcSwap;
use tauri::ipc::Channel;

use super::params::{MonitorParams, MonitorStatus, NativePitchTelemetryFrame, PitchTelemetryConfig};

const PITCH_QUEUE_CAP: usize = 96;

/// Lock-free telemetry written by the real-time audio render thread and read on status queries.
struct MonitorTelemetry {
    underruns: AtomicU32,
    overruns: AtomicU32,
    peak_bits: AtomicU32,
    drift_ppm: AtomicI32,
    gate_open: AtomicBool,
}

impl MonitorTelemetry {
    fn new() -> Self {
        Self {
            underruns: AtomicU32::new(0),
            overruns: AtomicU32::new(0),
            peak_bits: AtomicU32::new(0.0_f32.to_bits()),
            drift_ppm: AtomicI32::new(0),
            gate_open: AtomicBool::new(true),
        }
    }

    fn reset(&self) {
        self.underruns.store(0, Ordering::Relaxed);
        self.overruns.store(0, Ordering::Relaxed);
        self.peak_bits.store(0.0_f32.to_bits(), Ordering::Relaxed);
        self.drift_ppm.store(0, Ordering::Relaxed);
        self.gate_open.store(true, Ordering::Relaxed);
    }
}

pub struct NativeAudioEngine {
    stop_flag: Arc<AtomicBool>,
    #[cfg(windows)]
    stop_event: Option<Arc<win_impl::StopEvent>>,
    threads: Vec<JoinHandle<()>>,
    pub params: Arc<ArcSwap<MonitorParams>>,
    pub status: Arc<Mutex<MonitorStatus>>,
    telemetry: Arc<MonitorTelemetry>,
    pitch_enabled: Arc<AtomicBool>,
    pitch_config: Arc<ArcSwap<PitchTelemetryConfig>>,
    pitch_queue: Arc<Mutex<VecDeque<NativePitchTelemetryFrame>>>,
    pitch_wake: Arc<(Mutex<()>, Condvar)>,
}

impl NativeAudioEngine {
    pub fn new() -> Self {
        Self {
            stop_flag: Arc::new(AtomicBool::new(false)),
            #[cfg(windows)]
            stop_event: None,
            threads: Vec::new(),
            params: Arc::new(ArcSwap::from_pointee(MonitorParams::default())),
            status: Arc::new(Mutex::new(MonitorStatus::default())),
            telemetry: Arc::new(MonitorTelemetry::new()),
            pitch_enabled: Arc::new(AtomicBool::new(false)),
            pitch_config: Arc::new(ArcSwap::from_pointee(PitchTelemetryConfig::default())),
            pitch_queue: Arc::new(Mutex::new(VecDeque::with_capacity(PITCH_QUEUE_CAP))),
            pitch_wake: Arc::new((Mutex::new(()), Condvar::new())),
        }
    }

    pub fn update_params(&self, next: MonitorParams) {
        self.params.store(Arc::new(next));
    }

    /// Updates pitch telemetry configuration without restarting WASAPI.
    /// The optional channel parameter is retained for command backwards compatibility; frames are
    /// buffered in a bounded queue and drained by the frontend with backpressure.
    pub fn set_pitch_telemetry(
        &self,
        config: PitchTelemetryConfig,
        _channel: Option<Channel<NativePitchTelemetryFrame>>,
    ) {
        self.pitch_config.store(Arc::new(config));
        if !config.enabled {
            self.pitch_enabled.store(false, Ordering::Release);
            if let Ok(mut q) = self.pitch_queue.lock() {
                q.clear();
            }
            self.pitch_wake.1.notify_one();
            return;
        }
        self.pitch_enabled.store(true, Ordering::Release);
        self.pitch_wake.1.notify_one();
    }

    /// Drains all buffered pitch telemetry frames without blocking.
    pub fn drain_pitch_frames(&self) -> Vec<NativePitchTelemetryFrame> {
        let Ok(mut q) = self.pitch_queue.lock() else {
            return Vec::new();
        };
        if q.is_empty() {
            return Vec::new();
        }
        q.drain(..).collect()
    }

    pub fn status(&self) -> MonitorStatus {
        let mut st = self.status.lock().map(|s| s.clone()).unwrap_or_default();
        st.underruns = self.telemetry.underruns.load(Ordering::Relaxed);
        st.overruns = self.telemetry.overruns.load(Ordering::Relaxed);
        st.peak_level = f32::from_bits(self.telemetry.peak_bits.load(Ordering::Relaxed));
        st.drift_ppm = self.telemetry.drift_ppm.load(Ordering::Relaxed);
        st.gate_open = self.telemetry.gate_open.load(Ordering::Relaxed);
        st
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.pitch_wake.1.notify_all();
        #[cfg(windows)]
        if let Some(ref ev) = self.stop_event {
            ev.signal();
        }
        for handle in self.threads.drain(..) {
            let _ = handle.join();
        }
        #[cfg(windows)]
        {
            self.stop_event = None;
        }
        if let Ok(mut st) = self.status.lock() {
            st.running = false;
        }
        if let Ok(mut q) = self.pitch_queue.lock() {
            q.clear();
        }
        self.telemetry
            .peak_bits
            .store(0.0_f32.to_bits(), Ordering::Relaxed);
    }
}

impl Drop for NativeAudioEngine {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(not(windows))]
impl NativeAudioEngine {
    pub fn list_devices() -> Result<super::params::AudioDeviceList, String> {
        Ok(super::params::AudioDeviceList {
            inputs: Vec::new(),
            outputs: Vec::new(),
        })
    }

    pub fn start(
        &mut self,
        _input_hint: Option<String>,
        _output_hint: Option<String>,
        _capture_mode: Option<String>,
        _exclusive_capture: bool,
        _app_handle: Option<tauri::AppHandle>,
    ) -> Result<MonitorStatus, String> {
        Err("Native WASAPI low-latency monitor is only available on Windows.".into())
    }
}

#[cfg(windows)]
mod win_impl {
    use std::f32::consts::PI;
    use std::mem;
    use std::ptr;
    use std::sync::{atomic::Ordering, Arc};
    use std::thread;

    use nnnoiseless::DenoiseState;
    use ringbuf::{
        traits::{Consumer, Observer, Producer, Split},
        HeapRb,
    };
    use tauri::Emitter;
    use windows::{
        core::{w, GUID, PCWSTR},
        Win32::{
            Devices::FunctionDiscovery::PKEY_Device_FriendlyName,
            Foundation::{CloseHandle, BOOL, HANDLE, WAIT_EVENT, WAIT_OBJECT_0},
            Media::{
                Audio::{
                    eCapture, eConsole, eRender, AudioCategory_Other, AudioClientProperties,
                    EDataFlow, IAudioCaptureClient, IAudioClient3, IAudioRenderClient, IMMDevice,
                    IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
                    AUDCLNT_SHAREMODE_EXCLUSIVE, AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMOPTIONS_NONE,
                    AUDCLNT_STREAMOPTIONS_RAW, DEVICE_STATE_ACTIVE, WAVEFORMATEX,
                    WAVEFORMATEXTENSIBLE,
                },
                KernelStreaming::WAVE_FORMAT_EXTENSIBLE,
                Multimedia::WAVE_FORMAT_IEEE_FLOAT,
            },
            System::{
                Com::{
                    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
                    COINIT_MULTITHREADED, STGM_READ,
                },
                Threading::{
                    AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW,
                    SetEvent, WaitForMultipleObjects,
                },
            },
        },
    };

    use super::super::dsp::VocalDspChain;
    use super::super::params::{AudioDeviceInfo, AudioDeviceList, MonitorStatus};
    use super::super::pitch_telemetry::PitchAnalyzer;
    use super::NativeAudioEngine;

    const WAVE_FORMAT_PCM: u32 = 1;
    const KSDATAFORMAT_SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
        GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const RNNOISE_SR: u32 = 48_000;
    const AUDCLNT_E_DEVICE_INVALIDATED_CODE: i32 = 0x8889_0004_u32 as i32;
    const AUDCLNT_E_SERVICE_NOT_RUNNING_CODE: i32 = 0x8889_0010_u32 as i32;

    #[inline]
    fn is_device_lost_hr(code: i32) -> bool {
        code == AUDCLNT_E_DEVICE_INVALIDATED_CODE || code == AUDCLNT_E_SERVICE_NOT_RUNNING_CODE
    }

    /// Manual-reset Win32 event shared across capture/render threads for <1 ms shutdown wakeup.
    pub(super) struct StopEvent(HANDLE);
    unsafe impl Send for StopEvent {}
    unsafe impl Sync for StopEvent {}

    impl StopEvent {
        pub(super) fn new() -> Result<Self, String> {
            let h = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
                .map_err(|e| format!("CreateEventW(stop) failed: {e}"))?;
            Ok(Self(h))
        }

        pub(super) fn signal(&self) {
            if !self.0.is_invalid() {
                let _ = unsafe { SetEvent(self.0) };
            }
        }

        #[inline]
        fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for StopEvent {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    #[derive(Clone, Copy)]
    struct StreamFormat {
        sample_rate: u32,
        channels: usize,
        bits_per_sample: u16,
        is_float: bool,
    }

    struct ComGuard(bool);
    impl ComGuard {
        fn init() -> Self {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Self(hr.is_ok())
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    struct MmcssGuard(Option<HANDLE>);
    impl MmcssGuard {
        fn boost_pro_audio() -> Self {
            let mut task_index = 0u32;
            let handle =
                unsafe { AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task_index) }.ok();
            Self(handle)
        }
    }
    impl Drop for MmcssGuard {
        fn drop(&mut self) {
            if let Some(h) = self.0 {
                let _ = unsafe { AvRevertMmThreadCharacteristics(h) };
            }
        }
    }

    /// 4-point Catmull-Rom / Hermite cubic interpolator (bit-exact at t = 0, smooth across clock drift).
    #[inline]
    fn hermite4(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
        let c0 = y1;
        let c1 = 0.5 * (y2 - y0);
        let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
        let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
        ((c3 * t + c2) * t + c1) * t + c0
    }

    /// Push-based 4-point Hermite resampler (used when capture rate differs from 48 kHz RNNoise rate).
    struct HermitePushResampler {
        y: [f32; 4],
        pos: f64,
        ratio: f64,
        active: bool,
    }

    impl HermitePushResampler {
        fn new(src_sr: u32, dst_sr: u32) -> Self {
            Self {
                y: [0.0; 4],
                pos: 0.0,
                ratio: (src_sr.max(1) as f64) / (dst_sr.max(1) as f64),
                active: src_sr != dst_sr,
            }
        }

        #[inline]
        fn push<F: FnMut(f32)>(&mut self, sample: f32, emit: &mut F) {
            if !self.active {
                emit(sample);
                return;
            }
            self.y[0] = self.y[1];
            self.y[1] = self.y[2];
            self.y[2] = self.y[3];
            self.y[3] = sample;

            while self.pos < 1.0 {
                emit(hermite4(
                    self.y[0],
                    self.y[1],
                    self.y[2],
                    self.y[3],
                    self.pos as f32,
                ));
                self.pos += self.ratio;
            }
            self.pos -= 1.0;
        }
    }

    /// Pull-based 4-point Hermite resampler with PI clock-drift tracking for glitch-free dual-device monitoring.
    struct AdaptiveHermiteReader {
        y: [f32; 4],
        frac: f64,
        base_ratio: f64,
        filtered_err: f64,
        integral: f64,
        drift_corr: f64,
        primed: bool,
    }

    impl AdaptiveHermiteReader {
        fn new(src_sr: u32, dst_sr: u32) -> Self {
            Self {
                y: [0.0; 4],
                frac: 0.0,
                base_ratio: (src_sr.max(1) as f64) / (dst_sr.max(1) as f64),
                filtered_err: 0.0,
                integral: 0.0,
                drift_corr: 0.0,
                primed: false,
            }
        }

        fn prime<C: Consumer<Item = f32>>(&mut self, cons: &mut C) {
            for slot in &mut self.y {
                *slot = cons.try_pop().unwrap_or(0.0);
            }
            self.frac = 0.0;
            self.primed = true;
        }

        /// Nudges playback ratio by up to ±0.5% to keep ring buffer centered despite crystal clock mismatch.
        fn update_drift(&mut self, occupied: usize, target_fill: usize) -> i32 {
            let err = (occupied as f64 - target_fill as f64) / (target_fill.max(1) as f64);
            self.filtered_err = self.filtered_err * 0.94 + err * 0.06;
            self.integral = (self.integral + self.filtered_err * 0.00004).clamp(-0.0025, 0.0025);
            let prop = (self.filtered_err * 0.0018).clamp(-0.0035, 0.0035);
            self.drift_corr = (self.integral + prop).clamp(-0.005, 0.005);
            (self.drift_corr * 1_000_000.0).round() as i32
        }

        #[inline]
        fn next_sample<C: Consumer<Item = f32>>(
            &mut self,
            cons: &mut C,
            underran: &mut bool,
        ) -> f32 {
            if !self.primed {
                self.prime(cons);
            }
            let out = hermite4(
                self.y[0],
                self.y[1],
                self.y[2],
                self.y[3],
                self.frac as f32,
            );
            let step = self.base_ratio * (1.0 + self.drift_corr);
            self.frac += step;
            while self.frac >= 1.0 {
                self.frac -= 1.0;
                let next = match cons.try_pop() {
                    Some(s) => s,
                    None => {
                        *underran = true;
                        self.y[3] * 0.96
                    }
                };
                self.y[0] = self.y[1];
                self.y[1] = self.y[2];
                self.y[2] = self.y[3];
                self.y[3] = next;
            }
            out
        }
    }

    /// 48 kHz RNNoise wrapper tuned for singing:
    /// - 80 Hz DC/hum blocker before neural analysis
    /// - Automatic pre-gain staging so quiet mic inputs never trigger speech-VAD dropouts
    /// - Smooth vocal-body rescue so sustained sung notes stay continuous while idle hiss drops out
    struct SingingSafeDenoiser {
        state: Box<DenoiseState<'static>>,
        hpf_alpha: f32,
        hpf_prev_x: f32,
        hpf_prev_y: f32,
        hpf_frame: [f32; DenoiseState::FRAME_SIZE],
        rnn_in: [f32; DenoiseState::FRAME_SIZE],
        rnn_out: [f32; DenoiseState::FRAME_SIZE],
        fill: usize,
        rnn_gain: f32,
        noise_floor_rms: f32,
        rescue_blend: f32,
    }

    impl SingingSafeDenoiser {
        fn new() -> Self {
            let hpf_alpha = 1.0 / (1.0 + (2.0 * PI * 80.0 / RNNOISE_SR as f32));
            Self {
                state: DenoiseState::new(),
                hpf_alpha,
                hpf_prev_x: 0.0,
                hpf_prev_y: 0.0,
                hpf_frame: [0.0; DenoiseState::FRAME_SIZE],
                rnn_in: [0.0; DenoiseState::FRAME_SIZE],
                rnn_out: [0.0; DenoiseState::FRAME_SIZE],
                fill: 0,
                rnn_gain: 2.0,
                noise_floor_rms: 0.004,
                rescue_blend: 0.0,
            }
        }

        #[inline]
        fn push_48k_sample<F: FnMut(f32)>(&mut self, x: f32, trim_db: f32, emit: &mut F) {
            let y = self.hpf_alpha * (self.hpf_prev_y + x - self.hpf_prev_x);
            self.hpf_prev_x = x;
            self.hpf_prev_y = if y.abs() < 1e-20 { 0.0 } else { y };

            self.hpf_frame[self.fill] = self.hpf_prev_y;
            self.fill += 1;
            if self.fill < DenoiseState::FRAME_SIZE {
                return;
            }
            self.fill = 0;

            let n = DenoiseState::FRAME_SIZE as f32;
            let mut in_sum_sq = 0.0f32;
            let mut in_peak = 0.0f32;
            for &s in &self.hpf_frame {
                in_sum_sq += s * s;
                let a = s.abs();
                if a > in_peak {
                    in_peak = a;
                }
            }
            let in_rms = (in_sum_sq / n).sqrt();

            let trim_boost = 10.0_f32.powf(trim_db.clamp(0.0, 12.0) * 0.05);
            let target_gain = (1.8 * trim_boost)
                .clamp(1.0, 4.5)
                .min(0.88 / in_peak.max(0.02));
            self.rnn_gain = self.rnn_gain * 0.7 + target_gain * 0.3;

            let scale_in = self.rnn_gain * 32768.0;
            for i in 0..DenoiseState::FRAME_SIZE {
                self.rnn_in[i] = (self.hpf_frame[i] * self.rnn_gain).clamp(-0.98, 0.98) * 32768.0;
            }

            let vad_prob = self.state.process_frame(&mut self.rnn_out, &self.rnn_in);

            let inv_scale = 1.0 / scale_in.max(1.0);
            let mut out_sum_sq = 0.0f32;
            for i in 0..DenoiseState::FRAME_SIZE {
                let cleaned = self.rnn_out[i] * inv_scale;
                self.rnn_out[i] = cleaned;
                out_sum_sq += cleaned * cleaned;
            }
            let out_rms = (out_sum_sq / n).sqrt();

            if vad_prob < 0.25 && in_rms < self.noise_floor_rms * 2.5 {
                let alpha = if in_rms < self.noise_floor_rms {
                    0.08
                } else {
                    0.01
                };
                self.noise_floor_rms = self.noise_floor_rms * (1.0 - alpha) + in_rms * alpha;
            } else if in_rms < self.noise_floor_rms {
                self.noise_floor_rms = self.noise_floor_rms * 0.92 + in_rms * 0.08;
            }

            let voice_thresh = (self.noise_floor_rms * 3.2).max(0.008);
            let target_rescue = if in_rms > voice_thresh && out_rms < in_rms * 0.58 {
                let deficit = ((in_rms * 0.68 - out_rms) / in_rms.max(1e-5)).clamp(0.0, 1.0);
                (deficit * 0.65).clamp(0.0, 0.55)
            } else {
                0.0
            };

            for i in 0..DenoiseState::FRAME_SIZE {
                self.rescue_blend += 0.01 * (target_rescue - self.rescue_blend);
                let mixed = self.rnn_out[i] * (1.0 - self.rescue_blend)
                    + self.hpf_frame[i] * self.rescue_blend;
                emit(mixed.clamp(-1.0, 1.0));
            }
        }
    }

    unsafe fn device_id_and_label(dev: &IMMDevice) -> (String, String) {
        let id = dev
            .GetId()
            .ok()
            .map(|pw| {
                let s = pw.to_string().unwrap_or_default();
                CoTaskMemFree(Some(pw.0 as *const _));
                s
            })
            .unwrap_or_default();

        let label = dev
            .OpenPropertyStore(STGM_READ)
            .ok()
            .and_then(|store| store.GetValue(&PKEY_Device_FriendlyName).ok())
            .map(|prop| prop.to_string())
            .unwrap_or_else(|| "Audio device".into());

        (id, label)
    }

    unsafe fn parse_wave_format(fmt_ptr: *const WAVEFORMATEX) -> Result<StreamFormat, String> {
        let base = ptr::read_unaligned(fmt_ptr);
        let tag = base.wFormatTag as u32;
        let sample_rate = base.nSamplesPerSec;
        let raw_channels = base.nChannels;
        let bits_per_sample = base.wBitsPerSample;

        let is_float = if tag == WAVE_FORMAT_IEEE_FLOAT {
            true
        } else if tag == WAVE_FORMAT_PCM {
            false
        } else if tag == WAVE_FORMAT_EXTENSIBLE {
            let ext = ptr::read_unaligned(fmt_ptr as *const WAVEFORMATEXTENSIBLE);
            let sub = ptr::read_unaligned(ptr::addr_of!(ext.SubFormat));
            if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT {
                true
            } else if sub == KSDATAFORMAT_SUBTYPE_PCM {
                false
            } else {
                return Err("Unsupported WASAPI subformat.".into());
            }
        } else {
            return Err(format!("Unsupported WASAPI format tag: {tag}"));
        };

        if !matches!(
            (is_float, bits_per_sample),
            (true, 32) | (false, 16) | (false, 24) | (false, 32)
        ) {
            return Err(format!(
                "Unsupported WASAPI bit depth: {bits_per_sample} ({})",
                if is_float { "float" } else { "PCM" }
            ));
        }

        Ok(StreamFormat {
            sample_rate,
            channels: raw_channels.max(1) as usize,
            bits_per_sample,
            is_float,
        })
    }

    unsafe fn enumerate_flow(
        enumerator: &IMMDeviceEnumerator,
        flow: EDataFlow,
    ) -> Result<Vec<AudioDeviceInfo>, String> {
        let default_id = enumerator
            .GetDefaultAudioEndpoint(flow, eConsole)
            .ok()
            .map(|d| device_id_and_label(&d).0)
            .unwrap_or_default();

        let collection = enumerator
            .EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)
            .map_err(|e| format!("EnumAudioEndpoints failed: {e}"))?;
        let count = collection
            .GetCount()
            .map_err(|e| format!("GetCount failed: {e}"))?;

        let mut list = Vec::with_capacity(count as usize);
        for i in 0..count {
            if let Ok(dev) = collection.Item(i) {
                let (id, label) = device_id_and_label(&dev);
                let is_default = !default_id.is_empty() && id == default_id;
                list.push(AudioDeviceInfo {
                    id,
                    label,
                    is_default,
                });
            }
        }
        Ok(list)
    }

    unsafe fn resolve_device(
        enumerator: &IMMDeviceEnumerator,
        flow: EDataFlow,
        hint: Option<&str>,
    ) -> Result<(IMMDevice, String), String> {
        let clean_hint = hint.unwrap_or("").trim();
        if !clean_hint.is_empty() {
            let needle = clean_hint.to_lowercase();
            let collection = enumerator
                .EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)
                .map_err(|e| format!("EnumAudioEndpoints failed: {e}"))?;
            let count = collection.GetCount().unwrap_or(0);
            for i in 0..count {
                if let Ok(dev) = collection.Item(i) {
                    let (id, label) = device_id_and_label(&dev);
                    let label_lc = label.to_lowercase();
                    if id.eq_ignore_ascii_case(clean_hint)
                        || label_lc == needle
                        || label_lc.contains(&needle)
                        || needle.contains(&label_lc)
                    {
                        return Ok((dev, label));
                    }
                }
            }
        }
        let dev = enumerator
            .GetDefaultAudioEndpoint(flow, eConsole)
            .map_err(|e| format!("No active default Windows audio endpoint: {e}"))?;
        let (_, label) = device_id_and_label(&dev);
        Ok((dev, label))
    }

    unsafe fn init_low_latency_client(
        device: &IMMDevice,
        is_capture: bool,
        capture_mode: &str,
        exclusive_capture: bool,
    ) -> Result<(IAudioClient3, StreamFormat, u32, bool, bool, HandleGuard), String> {
        let client: IAudioClient3 = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("Could not activate IAudioClient3: {e}"))?;

        if is_capture {
            let want_raw = capture_mode == "studio" || capture_mode == "denoise";
            let props = AudioClientProperties {
                cbSize: mem::size_of::<AudioClientProperties>() as u32,
                bIsOffload: BOOL(0),
                eCategory: AudioCategory_Other,
                Options: if want_raw {
                    AUDCLNT_STREAMOPTIONS_RAW
                } else {
                    AUDCLNT_STREAMOPTIONS_NONE
                },
            };
            if client.SetClientProperties(&props).is_err() && want_raw {
                let fallback = AudioClientProperties {
                    cbSize: mem::size_of::<AudioClientProperties>() as u32,
                    bIsOffload: BOOL(0),
                    eCategory: AudioCategory_Other,
                    Options: AUDCLNT_STREAMOPTIONS_NONE,
                };
                let _ = client.SetClientProperties(&fallback);
            }
        }

        let fmt_ptr = client
            .GetMixFormat()
            .map_err(|e| format!("GetMixFormat failed: {e}"))?;
        let fmt = match parse_wave_format(fmt_ptr) {
            Ok(f) => f,
            Err(e) => {
                CoTaskMemFree(Some(fmt_ptr as *const _));
                return Err(e);
            }
        };

        let mut initialized = false;
        let mut used_low_latency = false;
        let mut used_exclusive = false;
        let mut active_fmt = fmt;
        let mut active_period = fmt.sample_rate / 100;

        // Safe Exclusive capture ONLY (never blocks headphone/speaker render endpoint).
        // Any error silently falls back to IAudioClient3 low-latency shared mode.
        if is_capture && exclusive_capture {
            let mut def_hns = 0i64;
            let mut min_hns = 0i64;
            if client
                .GetDevicePeriod(Some(&mut def_hns), Some(&mut min_hns))
                .is_ok()
                && min_hns > 0
            {
                let mut chosen_fmt_ptr: *const WAVEFORMATEX = fmt_ptr;
                let mut closest_ptr: *mut WAVEFORMATEX = ptr::null_mut();
                let supported_hr = client.IsFormatSupported(
                    AUDCLNT_SHAREMODE_EXCLUSIVE,
                    fmt_ptr,
                    Some(&mut closest_ptr),
                );
                if supported_hr.is_err() {
                    if !closest_ptr.is_null() {
                        if parse_wave_format(closest_ptr).is_ok() {
                            chosen_fmt_ptr = closest_ptr;
                        }
                    }
                }
                if let Ok(parsed_excl) = parse_wave_format(chosen_fmt_ptr) {
                    if client
                        .Initialize(
                            AUDCLNT_SHAREMODE_EXCLUSIVE,
                            AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                            min_hns,
                            min_hns,
                            chosen_fmt_ptr,
                            None,
                        )
                        .is_ok()
                    {
                        initialized = true;
                        used_low_latency = true;
                        used_exclusive = true;
                        active_fmt = parsed_excl;
                        active_period = ((parsed_excl.sample_rate as f64)
                            * (min_hns as f64 / 10_000_000.0))
                            .round()
                            .max(32.0) as u32;
                    }
                }
                if !closest_ptr.is_null() {
                    CoTaskMemFree(Some(closest_ptr as *const _));
                }
            }
        }

        if !initialized {
            let mut default_period = 0u32;
            let mut fundamental_period = 0u32;
            let mut min_period = 0u32;
            let mut max_period = 0u32;
            let period_ok = client
                .GetSharedModeEnginePeriod(
                    fmt_ptr,
                    &mut default_period,
                    &mut fundamental_period,
                    &mut min_period,
                    &mut max_period,
                )
                .is_ok();

            if default_period > 0 {
                active_period = default_period;
            }

            let requested_period = if is_capture && capture_mode == "os-voice" && default_period > 0
            {
                default_period
            } else {
                min_period
            };

            if period_ok && requested_period > 0 {
                if client
                    .InitializeSharedAudioStream(
                        AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                        requested_period,
                        fmt_ptr,
                        None,
                    )
                    .is_ok()
                {
                    initialized = true;
                    used_low_latency = requested_period == min_period;
                    active_period = requested_period;
                }
            }
        }

        if !initialized {
            let init_res = client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                0,
                0,
                fmt_ptr,
                None,
            );
            if let Err(e) = init_res {
                CoTaskMemFree(Some(fmt_ptr as *const _));
                return Err(format!("WASAPI stream initialize failed: {e}"));
            }
        }

        CoTaskMemFree(Some(fmt_ptr as *const _));

        let ev = CreateEventW(None, false, false, PCWSTR::null())
            .map_err(|e| format!("CreateEventW failed: {e}"))?;
        let ev_guard = HandleGuard(ev);
        client
            .SetEventHandle(ev_guard.0)
            .map_err(|e| format!("SetEventHandle failed: {e}"))?;

        Ok((
            client,
            active_fmt,
            active_period,
            used_low_latency,
            used_exclusive,
            ev_guard,
        ))
    }

    #[inline]
    unsafe fn read_channel_sample(
        data: *const u8,
        frame_idx: usize,
        channel_idx: usize,
        fmt: StreamFormat,
    ) -> f32 {
        let sample_idx = frame_idx * fmt.channels + channel_idx;
        if fmt.is_float && fmt.bits_per_sample == 32 {
            *(data as *const f32).add(sample_idx)
        } else if !fmt.is_float && fmt.bits_per_sample == 16 {
            (*(data as *const i16).add(sample_idx) as f32) / 32_768.0
        } else if !fmt.is_float && fmt.bits_per_sample == 32 {
            (*(data as *const i32).add(sample_idx) as f32) / 2_147_483_648.0
        } else if !fmt.is_float && fmt.bits_per_sample == 24 {
            let off = sample_idx * 3;
            let b0 = *data.add(off) as u32;
            let b1 = *data.add(off + 1) as u32;
            let b2 = *data.add(off + 2) as u32;
            let signed = ((b0 | (b1 << 8) | (b2 << 16)) << 8) as i32 >> 8;
            (signed as f32) / 8_388_608.0
        } else {
            0.0
        }
    }

    /// Reads mono capture sample respecting `channel_mode` (0 = Sum all, 1 = Ch 1/Left, 2 = Ch 2/Right).
    #[inline]
    unsafe fn read_mono_sample(
        data: *const u8,
        frame_idx: usize,
        fmt: StreamFormat,
        channel_mode: u8,
    ) -> f32 {
        let ch = fmt.channels;
        if ch <= 1 || channel_mode == 1 {
            return read_channel_sample(data, frame_idx, 0, fmt);
        }
        if channel_mode == 2 {
            return read_channel_sample(data, frame_idx, 1.min(ch - 1), fmt);
        }
        let mut sum = 0.0f32;
        for c in 0..ch {
            sum += read_channel_sample(data, frame_idx, c, fmt);
        }
        sum / (ch as f32)
    }

    #[inline]
    unsafe fn write_channel_sample(
        data: *mut u8,
        frame_idx: usize,
        channel_idx: usize,
        fmt: StreamFormat,
        val: f32,
    ) {
        let sample_idx = frame_idx * fmt.channels + channel_idx;
        let clamped = val.clamp(-1.0, 1.0);
        if fmt.is_float && fmt.bits_per_sample == 32 {
            *(data as *mut f32).add(sample_idx) = val;
        } else if !fmt.is_float && fmt.bits_per_sample == 16 {
            *(data as *mut i16).add(sample_idx) = (clamped * 32_767.0) as i16;
        } else if !fmt.is_float && fmt.bits_per_sample == 32 {
            *(data as *mut i32).add(sample_idx) = (clamped * 2_147_483_520.0) as i32;
        } else if !fmt.is_float && fmt.bits_per_sample == 24 {
            let v = (clamped * 8_388_607.0) as i32;
            let off = sample_idx * 3;
            *data.add(off) = (v & 0xff) as u8;
            *data.add(off + 1) = ((v >> 8) & 0xff) as u8;
            *data.add(off + 2) = ((v >> 16) & 0xff) as u8;
        }
    }

    #[inline]
    unsafe fn write_stereo_frame(
        data: *mut u8,
        frame_idx: usize,
        fmt: StreamFormat,
        l: f32,
        r: f32,
    ) {
        let ch = fmt.channels;
        if ch == 1 {
            write_channel_sample(data, frame_idx, 0, fmt, (l + r) * 0.5);
        } else {
            write_channel_sample(data, frame_idx, 0, fmt, l);
            write_channel_sample(data, frame_idx, 1, fmt, r);
            for c in 2..ch {
                write_channel_sample(data, frame_idx, c, fmt, 0.0);
            }
        }
    }

    impl NativeAudioEngine {
        pub fn list_devices() -> Result<AudioDeviceList, String> {
            let _com = ComGuard::init();
            unsafe {
                let enumerator: IMMDeviceEnumerator =
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                        .map_err(|e| format!("Could not create MMDeviceEnumerator: {e}"))?;
                let inputs = enumerate_flow(&enumerator, eCapture)?;
                let outputs = enumerate_flow(&enumerator, eRender)?;
                Ok(AudioDeviceList { inputs, outputs })
            }
        }

        pub fn start(
            &mut self,
            input_hint: Option<String>,
            output_hint: Option<String>,
            capture_mode: Option<String>,
            exclusive_capture: bool,
            app_handle: Option<tauri::AppHandle>,
        ) -> Result<MonitorStatus, String> {
            self.stop();
            self.stop_flag.store(false, Ordering::SeqCst);
            self.telemetry.reset();

            let stop_event = Arc::new(StopEvent::new()?);
            self.stop_event = Some(Arc::clone(&stop_event));

            let mode = match capture_mode.as_deref() {
                Some("studio") => "studio".to_string(),
                Some("denoise") => "denoise".to_string(),
                _ => "os-voice".to_string(),
            };

            let (tx_ready, rx_ready) = std::sync::mpsc::channel::<Result<MonitorStatus, String>>();
            let stop_flag = Arc::clone(&self.stop_flag);
            let params_ref = Arc::clone(&self.params);
            let status_ref = Arc::clone(&self.status);
            let telemetry_ref = Arc::clone(&self.telemetry);
            let ren_stop_ev = Arc::clone(&stop_event);
            let pitch_enabled_ref = Arc::clone(&self.pitch_enabled);
            let pitch_config_ref = Arc::clone(&self.pitch_config);
            let pitch_queue_ref = Arc::clone(&self.pitch_queue);
            let pitch_wake_ref = Arc::clone(&self.pitch_wake);

            let handle = thread::Builder::new()
                .name("kanta-wasapi-render".into())
                .spawn(move || {
                    let _com = ComGuard::init();
                    let _mmcss = MmcssGuard::boost_pro_audio();

                    let init_result = (|| -> Result<_, String> {
                        unsafe {
                            let enumerator: IMMDeviceEnumerator =
                                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                                    .map_err(|e| format!("MMDeviceEnumerator failed: {e}"))?;
                            let (in_dev, in_label) =
                                resolve_device(&enumerator, eCapture, input_hint.as_deref())?;
                            let (out_dev, out_label) =
                                resolve_device(&enumerator, eRender, output_hint.as_deref())?;

                            let (cap_client, cap_fmt, cap_period, cap_ll, cap_excl, cap_ev) =
                                init_low_latency_client(&in_dev, true, &mode, exclusive_capture)?;
                            let (ren_client, ren_fmt, ren_period, ren_ll, _ren_excl, ren_ev) =
                                init_low_latency_client(&out_dev, false, &mode, false)?;

                            let cap_service: IAudioCaptureClient = cap_client
                                .GetService()
                                .map_err(|e| format!("GetService(IAudioCaptureClient) failed: {e}"))?;
                            let ren_service: IAudioRenderClient = ren_client
                                .GetService()
                                .map_err(|e| format!("GetService(IAudioRenderClient) failed: {e}"))?;
                            let ren_buf_frames = ren_client
                                .GetBufferSize()
                                .map_err(|e| format!("GetBufferSize failed: {e}"))?;

                            let use_rnnoise = mode == "denoise";
                            let post_sr = if use_rnnoise {
                                RNNOISE_SR
                            } else {
                                cap_fmt.sample_rate
                            };
                            let scaled_ren_burst = ((ren_period as f64)
                                * (post_sr as f64 / ren_fmt.sample_rate.max(1) as f64))
                                .ceil() as usize;
                            let scaled_cap_burst = ((cap_period as f64)
                                * (post_sr as f64 / cap_fmt.sample_rate.max(1) as f64))
                                .ceil() as usize;
                            let burst_unit = scaled_ren_burst
                                .max(scaled_cap_burst)
                                .max(if mode != "studio" {
                                    DenoiseState::FRAME_SIZE
                                } else {
                                    0
                                })
                                .max(64);
                            let min_target_fill = burst_unit + (burst_unit / 6).max(48);
                            let max_target_fill = burst_unit + (burst_unit / 2).max(128);
                            let target_fill = if mode == "studio" {
                                min_target_fill
                            } else {
                                max_target_fill
                            };
                            let prefill_frames = ren_period.min(ren_buf_frames).max(1);

                            if let Ok(ptr_init) = ren_service.GetBuffer(prefill_frames) {
                                let bytes = (prefill_frames as usize)
                                    * ren_fmt.channels
                                    * ((ren_fmt.bits_per_sample as usize) / 8);
                                ptr::write_bytes(ptr_init, 0, bytes);
                                let _ = ren_service.ReleaseBuffer(prefill_frames, 0);
                            }

                            Ok((
                                in_label,
                                out_label,
                                cap_client,
                                cap_service,
                                cap_fmt,
                                cap_period,
                                cap_ll,
                                cap_excl,
                                cap_ev,
                                ren_client,
                                ren_service,
                                ren_fmt,
                                ren_period,
                                ren_ll,
                                ren_ev,
                                ren_buf_frames,
                                use_rnnoise,
                                post_sr,
                                burst_unit,
                                target_fill,
                                max_target_fill,
                            ))
                        }
                    })();

                    let (
                        in_label,
                        out_label,
                        cap_client,
                        cap_service,
                        cap_fmt,
                        cap_period,
                        cap_ll,
                        cap_excl,
                        cap_ev,
                        ren_client,
                        ren_service,
                        ren_fmt,
                        ren_period,
                        ren_ll,
                        ren_ev,
                        ren_buf_frames,
                        use_rnnoise,
                        post_sr,
                        burst_unit,
                        mut target_fill,
                        max_target_fill,
                    ) = match init_result {
                        Ok(tuple) => tuple,
                        Err(err) => {
                            if let Ok(mut st) = status_ref.lock() {
                                st.running = false;
                                st.error = Some(err.clone());
                            }
                            let _ = tx_ready.send(Err(err));
                            return;
                        }
                    };

                    let cap_ms = (cap_period as f32 / cap_fmt.sample_rate.max(1) as f32) * 1000.0;
                    let ring_ms = (target_fill as f32 / post_sr.max(1) as f32) * 1000.0;
                    let ren_ms = (ren_period as f32 / ren_fmt.sample_rate.max(1) as f32) * 1000.0;
                    let rnn_ms = if use_rnnoise { 10.0 } else { 0.0 };
                    let est_rt_ms = ((cap_ms + ring_ms + ren_ms + rnn_ms) * 10.0).round() / 10.0;

                    let live_status = MonitorStatus {
                        supported: true,
                        running: true,
                        input_label: in_label,
                        output_label: out_label,
                        sample_rate: ren_fmt.sample_rate,
                        capture_period_frames: cap_period,
                        render_period_frames: ren_period,
                        estimated_roundtrip_ms: est_rt_ms,
                        low_latency_shared: cap_ll || ren_ll,
                        exclusive_capture: cap_excl,
                        input_channels: cap_fmt.channels as u16,
                        underruns: 0,
                        overruns: 0,
                        peak_level: 0.0,
                        drift_ppm: 0,
                        gate_open: true,
                        error: None,
                    };
                    if let Ok(mut st) = status_ref.lock() {
                        *st = live_status.clone();
                    }

                    let max_fill = max_target_fill + burst_unit * 3;
                    let rb_cap = (max_fill * 4).max(16_384);
                    let rb = HeapRb::<f32>::new(rb_cap);
                    let (mut prod, mut cons) = rb.split();

                    let pitch_rb = HeapRb::<f32>::new(16_384);
                    let (mut pitch_prod, mut pitch_cons) = pitch_rb.split();
                    let start_instant = std::time::Instant::now();

                    if let Err(e) = unsafe { cap_client.Start() } {
                        let _ = tx_ready.send(Err(format!("Could not start WASAPI capture: {e}")));
                        return;
                    }
                    if let Err(e) = unsafe { ren_client.Start() } {
                        let _ = unsafe { cap_client.Stop() };
                        let _ = tx_ready.send(Err(format!("Could not start WASAPI render: {e}")));
                        return;
                    }

                    let _ = tx_ready.send(Ok(live_status));

                    struct SendCap {
                        client: IAudioClient3,
                        service: IAudioCaptureClient,
                        event: HandleGuard,
                    }
                    unsafe impl Send for SendCap {}
                    let send_cap = SendCap {
                        client: cap_client,
                        service: cap_service,
                        event: cap_ev,
                    };

                    let cap_stop = Arc::clone(&stop_flag);
                    let cap_stop_ev = Arc::clone(&ren_stop_ev);
                    let cap_params = Arc::clone(&params_ref);
                    let cap_status = Arc::clone(&status_ref);
                    let cap_pitch_enabled = Arc::clone(&pitch_enabled_ref);
                    let cap_pitch_wake = Arc::clone(&pitch_wake_ref);
                    let cap_pitch_hop = ((post_sr as f32 * 0.008).round() as usize).max(64);
                    let cap_thread = thread::Builder::new()
                        .name("kanta-wasapi-capture".into())
                        .spawn(move || {
                            let _com_cap = ComGuard::init();
                            let _mmcss_cap = MmcssGuard::boost_pro_audio();
                            let send_cap = send_cap;

                            let mut pre_resampler = if use_rnnoise {
                                HermitePushResampler::new(cap_fmt.sample_rate, RNNOISE_SR)
                            } else {
                                HermitePushResampler::new(cap_fmt.sample_rate, cap_fmt.sample_rate)
                            };
                            let mut denoiser = if use_rnnoise {
                                Some(SingingSafeDenoiser::new())
                            } else {
                                None
                            };

                            let wait_handles = [send_cap.event.0, cap_stop_ev.raw()];
                            let stop_wait_code = WAIT_EVENT(WAIT_OBJECT_0.0 + 1);

                            while !cap_stop.load(Ordering::Relaxed) {
                                let wait =
                                    unsafe { WaitForMultipleObjects(&wait_handles, false, 60) };
                                if wait == stop_wait_code || cap_stop.load(Ordering::Relaxed) {
                                    break;
                                }
                                if wait != WAIT_OBJECT_0 {
                                    continue;
                                }

                                let p_cur = cap_params.load();
                                let trim_db = p_cur.input_trim_db;
                                let channel_mode = p_cur.input_channel_mode;
                                let tap_pitch = cap_pitch_enabled.load(Ordering::Relaxed);

                                loop {
                                    let packet = match unsafe { send_cap.service.GetNextPacketSize() }
                                    {
                                        Ok(n) => n,
                                        Err(e) => {
                                            if is_device_lost_hr(e.code().0) {
                                                if let Ok(mut st) = cap_status.lock() {
                                                    st.error = Some(
                                                        "Microphone disconnected or changed."
                                                            .into(),
                                                    );
                                                }
                                                cap_stop.store(true, Ordering::SeqCst);
                                                cap_stop_ev.signal();
                                            }
                                            break;
                                        }
                                    };
                                    if packet == 0 {
                                        break;
                                    }
                                    let mut data_ptr: *mut u8 = ptr::null_mut();
                                    let mut frames = 0u32;
                                    let mut flags = 0u32;
                                    let res = unsafe {
                                        send_cap.service.GetBuffer(
                                            &mut data_ptr,
                                            &mut frames,
                                            &mut flags,
                                            None,
                                            None,
                                        )
                                    };
                                    if let Err(e) = res {
                                        if is_device_lost_hr(e.code().0) {
                                            if let Ok(mut st) = cap_status.lock() {
                                                st.error = Some(
                                                    "Microphone disconnected or changed.".into(),
                                                );
                                            }
                                            cap_stop.store(true, Ordering::SeqCst);
                                            cap_stop_ev.signal();
                                        }
                                        break;
                                    }

                                    let is_silent =
                                        (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0
                                            || data_ptr.is_null();

                                    for i in 0..(frames as usize) {
                                        let s = if is_silent {
                                            0.0
                                        } else {
                                            unsafe {
                                                read_mono_sample(data_ptr, i, cap_fmt, channel_mode)
                                            }
                                        };

                                        if let Some(ref mut dn) = denoiser {
                                            pre_resampler.push(s, &mut |s48| {
                                                dn.push_48k_sample(s48, trim_db, &mut |clean| {
                                                    let _ = prod.try_push(clean);
                                                    if tap_pitch {
                                                        let _ = pitch_prod.try_push(clean);
                                                    }
                                                });
                                            });
                                        } else {
                                            let _ = prod.try_push(s);
                                            if tap_pitch {
                                                let _ = pitch_prod.try_push(s);
                                            }
                                        }
                                    }

                                    let _ = unsafe { send_cap.service.ReleaseBuffer(frames) };
                                    if tap_pitch && pitch_prod.occupied_len() >= cap_pitch_hop {
                                        cap_pitch_wake.1.notify_one();
                                    }
                                }
                            }
                            let _ = unsafe { send_cap.client.Stop() };
                        })
                        .ok();

                    let pitch_stop = Arc::clone(&stop_flag);
                    let pitch_en = Arc::clone(&pitch_enabled_ref);
                    let pitch_cfg = Arc::clone(&pitch_config_ref);
                    let pitch_q = Arc::clone(&pitch_queue_ref);
                    let pitch_wake = Arc::clone(&pitch_wake_ref);
                    let base_hw_latency_ms = cap_ms + rnn_ms;
                    let pitch_thread = thread::Builder::new()
                        .name("kanta-pitch-analysis".into())
                        .spawn(move || {
                            let mut analyzer = PitchAnalyzer::new(post_sr);
                            let hop_samples = analyzer.hop_samples();
                            let mut was_enabled = false;
                            let mut last_was_quiet = false;
                            let mut last_quiet_emit_ms = -1000.0_f64;
                            let wake_timeout = std::time::Duration::from_millis(100);
                            let poll_sleep = std::time::Duration::from_millis(4);

                            while !pitch_stop.load(Ordering::Relaxed) {
                                if !pitch_en.load(Ordering::Acquire) {
                                    if was_enabled {
                                        pitch_cons.clear();
                                        analyzer.reset();
                                        if let Ok(mut q) = pitch_q.lock() {
                                            q.clear();
                                        }
                                        was_enabled = false;
                                        last_was_quiet = false;
                                        last_quiet_emit_ms = -1000.0;
                                    }
                                    if let Ok(guard) = pitch_wake.0.lock() {
                                        if !pitch_stop.load(Ordering::Relaxed)
                                            && !pitch_en.load(Ordering::Acquire)
                                        {
                                            let _ = pitch_wake.1.wait_timeout(guard, wake_timeout);
                                        }
                                    }
                                    continue;
                                }

                                if !was_enabled {
                                    pitch_cons.clear();
                                    analyzer.reset();
                                    was_enabled = true;
                                    last_was_quiet = false;
                                    last_quiet_emit_ms = -1000.0;
                                }

                                let cfg = pitch_cfg.load();
                                let now_ms = start_instant.elapsed().as_secs_f64() * 1000.0;
                                analyzer.drain_ringbuf(
                                    &mut pitch_cons,
                                    &cfg,
                                    now_ms,
                                    base_hw_latency_ms,
                                    |frame| {
                                        let is_quiet = !frame.voiced && frame.rms_db <= -55.0;
                                        if is_quiet
                                            && last_was_quiet
                                            && frame.timestamp_ms - last_quiet_emit_ms < 220.0
                                        {
                                            return;
                                        }
                                        last_was_quiet = is_quiet;
                                        if is_quiet {
                                            last_quiet_emit_ms = frame.timestamp_ms;
                                        }
                                        if let Ok(mut q) = pitch_q.lock() {
                                            if q.len() >= super::PITCH_QUEUE_CAP {
                                                q.pop_front();
                                            }
                                            q.push_back(frame);
                                        }
                                    },
                                );

                                if pitch_cons.occupied_len() < hop_samples {
                                    if let Ok(guard) = pitch_wake.0.lock() {
                                        if !pitch_stop.load(Ordering::Relaxed)
                                            && pitch_en.load(Ordering::Acquire)
                                            && pitch_cons.occupied_len() < hop_samples
                                        {
                                            let _ = pitch_wake.1.wait_timeout(guard, poll_sleep);
                                        }
                                    }
                                }
                            }
                        })
                        .ok();

                    let mut dsp = VocalDspChain::new(ren_fmt.sample_rate);
                    let mut reader = AdaptiveHermiteReader::new(post_sr, ren_fmt.sample_rate);
                    let mut primed = false;

                    let ren_wait_handles = [ren_ev.0, ren_stop_ev.raw()];
                    let stop_wait_code = WAIT_EVENT(WAIT_OBJECT_0.0 + 1);

                    while !stop_flag.load(Ordering::Relaxed) {
                        let wait =
                            unsafe { WaitForMultipleObjects(&ren_wait_handles, false, 60) };
                        if wait == stop_wait_code || stop_flag.load(Ordering::Relaxed) {
                            break;
                        }
                        if wait != WAIT_OBJECT_0 {
                            continue;
                        }

                        let padding = match unsafe { ren_client.GetCurrentPadding() } {
                            Ok(p) => p,
                            Err(e) => {
                                if is_device_lost_hr(e.code().0) {
                                    if let Ok(mut st) = status_ref.lock() {
                                        st.error =
                                            Some("Output audio device disconnected.".into());
                                    }
                                    stop_flag.store(true, Ordering::SeqCst);
                                    ren_stop_ev.signal();
                                }
                                break;
                            }
                        };
                        let avail = ren_buf_frames.saturating_sub(padding);
                        if avail == 0 {
                            continue;
                        }

                        // Always service the WASAPI render event in full so the Pro Audio thread
                        // never spins on an unserviced event handle (prevents DWM/GPU starvation).
                        let occ = cons.occupied_len();
                        if !primed {
                            if occ >= target_fill {
                                reader.prime(&mut cons);
                                primed = true;
                            } else if let Ok(ptr_out) = unsafe { ren_service.GetBuffer(avail) } {
                                for i in 0..(avail as usize) {
                                    unsafe { write_stereo_frame(ptr_out, i, ren_fmt, 0.0, 0.0) };
                                }
                                let _ = unsafe { ren_service.ReleaseBuffer(avail, 0) };
                                continue;
                            } else {
                                break;
                            }
                        }

                        let live_occ = if occ > max_fill + (avail as usize) {
                            let drop_count = occ - target_fill;
                            cons.skip(drop_count);
                            reader.prime(&mut cons);
                            telemetry_ref.overruns.fetch_add(1, Ordering::Relaxed);
                            target_fill
                        } else {
                            occ
                        };

                        let drift_ppm = reader.update_drift(live_occ, target_fill);
                        telemetry_ref.drift_ppm.store(drift_ppm, Ordering::Relaxed);

                        let ptr_out = match unsafe { ren_service.GetBuffer(avail) } {
                            Ok(p) => p,
                            Err(e) => {
                                if is_device_lost_hr(e.code().0) {
                                    if let Ok(mut st) = status_ref.lock() {
                                        st.error =
                                            Some("Output audio device disconnected.".into());
                                    }
                                    stop_flag.store(true, Ordering::SeqCst);
                                    ren_stop_ev.signal();
                                }
                                break;
                            }
                        };

                        let p_guard = params_ref.load();
                        dsp.prepare_block(&p_guard);

                        let mut block_peak = 0.0f32;
                        let mut underran = false;

                        for i in 0..(avail as usize) {
                            let mono = reader.next_sample(&mut cons, &mut underran);
                            let (l, r) = dsp.process_sample(mono, &p_guard);
                            let p = l.abs().max(r.abs());
                            if p > block_peak {
                                block_peak = p;
                            }
                            unsafe { write_stereo_frame(ptr_out, i, ren_fmt, l, r) };
                        }

                        if underran {
                            telemetry_ref.underruns.fetch_add(1, Ordering::Relaxed);
                            if mode == "studio" && target_fill < max_target_fill {
                                target_fill = (target_fill + (burst_unit / 4).max(32))
                                    .min(max_target_fill);
                            }
                        }
                        telemetry_ref
                            .peak_bits
                            .store(block_peak.to_bits(), Ordering::Relaxed);
                        telemetry_ref
                            .gate_open
                            .store(dsp.gate_is_open(), Ordering::Relaxed);

                        if let Err(e) = unsafe { ren_service.ReleaseBuffer(avail, 0) } {
                            if is_device_lost_hr(e.code().0) {
                                if let Ok(mut st) = status_ref.lock() {
                                    st.error = Some("Output audio device disconnected.".into());
                                }
                                stop_flag.store(true, Ordering::SeqCst);
                                ren_stop_ev.signal();
                                break;
                            }
                        }
                    }

                    let _ = unsafe { ren_client.Stop() };
                    stop_flag.store(true, Ordering::SeqCst);
                    pitch_wake_ref.1.notify_all();
                    ren_stop_ev.signal();
                    if let Some(ch) = cap_thread {
                        let _ = ch.join();
                    }
                    if let Some(ph) = pitch_thread {
                        let _ = ph.join();
                    }

                    let disconnected_status = if let Ok(mut st) = status_ref.lock() {
                        st.running = false;
                        st.underruns = telemetry_ref.underruns.load(Ordering::Relaxed);
                        st.overruns = telemetry_ref.overruns.load(Ordering::Relaxed);
                        st.peak_level = 0.0;
                        st.drift_ppm = telemetry_ref.drift_ppm.load(Ordering::Relaxed);
                        st.gate_open = telemetry_ref.gate_open.load(Ordering::Relaxed);
                        if st.error.is_some() {
                            Some(st.clone())
                        } else {
                            None
                        }
                    } else {
                        None
                    };

                    if let (Some(app), Some(st)) = (app_handle, disconnected_status) {
                        let _ = app.emit("mic-monitor-status", st);
                    }
                })
                .map_err(|e| format!("Could not spawn WASAPI monitor thread: {e}"))?;

            self.threads.push(handle);

            match rx_ready.recv() {
                Ok(Ok(status)) => Ok(status),
                Ok(Err(err)) => {
                    self.stop();
                    Err(err)
                }
                Err(_) => {
                    self.stop();
                    Err("WASAPI monitor thread exited unexpectedly.".into())
                }
            }
        }
    }
}