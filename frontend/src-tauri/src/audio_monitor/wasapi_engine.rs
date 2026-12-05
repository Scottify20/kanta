use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread::JoinHandle;

use arc_swap::ArcSwap;

use super::params::{MonitorParams, MonitorStatus};

pub struct NativeAudioEngine {
    stop_flag: Arc<AtomicBool>,
    threads: Vec<JoinHandle<()>>,
    pub params: Arc<ArcSwap<MonitorParams>>,
    pub status: Arc<Mutex<MonitorStatus>>,
}

impl NativeAudioEngine {
    pub fn new() -> Self {
        Self {
            stop_flag: Arc::new(AtomicBool::new(false)),
            threads: Vec::new(),
            params: Arc::new(ArcSwap::from_pointee(MonitorParams::default())),
            status: Arc::new(Mutex::new(MonitorStatus::default())),
        }
    }

    pub fn update_params(&self, next: MonitorParams) {
        self.params.store(Arc::new(next));
    }

    pub fn status(&self) -> MonitorStatus {
        self.status.lock().map(|s| s.clone()).unwrap_or_default()
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        for handle in self.threads.drain(..) {
            let _ = handle.join();
        }
        if let Ok(mut st) = self.status.lock() {
            st.running = false;
        }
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
    ) -> Result<MonitorStatus, String> {
        Err("Native WASAPI low-latency monitor is only available on Windows.".into())
    }
}

#[cfg(windows)]
mod win_impl {
    use std::ptr;
    use std::sync::{atomic::Ordering, Arc};
    use std::thread;

    use ringbuf::{
        traits::{Consumer, Observer, Producer, Split},
        HeapRb,
    };
    use windows::{
        core::w,
        Win32::{
            Devices::FunctionDiscovery::PKEY_Device_FriendlyName,
            Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0},
            Media::{
                Audio::{
                    eCapture, eConsole, eRender, EDataFlow, IAudioCaptureClient, IAudioClient3,
                    IAudioRenderClient, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
                    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK, DEVICE_STATE_ACTIVE, WAVEFORMATEX,
                    WAVEFORMATEXTENSIBLE,
                },
                KernelStreaming::{
                    KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, KSDATAFORMAT_SUBTYPE_PCM,
                    WAVE_FORMAT_EXTENSIBLE,
                },
                Multimedia::{WAVE_FORMAT_IEEE_FLOAT, WAVE_FORMAT_PCM},
            },
            System::{
                Com::{
                    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
                    COINIT_MULTITHREADED, STGM_READ,
                },
                Threading::{
                    AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW,
                    WaitForSingleObject,
                },
            },
        },
    };

    use super::super::dsp::VocalDspChain;
    use super::super::params::{AudioDeviceInfo, AudioDeviceList, MonitorStatus};
    use super::NativeAudioEngine;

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

        Ok(StreamFormat {
            sample_rate: base.nSamplesPerSec,
            channels: base.nChannels.max(1) as usize,
            bits_per_sample: base.wBitsPerSample,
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
    ) -> Result<(IAudioClient3, StreamFormat, u32, bool, HandleGuard), String> {
        let client: IAudioClient3 = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("Could not activate IAudioClient3: {e}"))?;

        let fmt_ptr = client
            .GetMixFormat()
            .map_err(|e| format!("GetMixFormat failed: {e}"))?;
        let parsed = parse_wave_format(fmt_ptr);
        let fmt = match parsed {
            Ok(f) => f,
            Err(e) => {
                CoTaskMemFree(Some(fmt_ptr as *const _));
                return Err(e);
            }
        };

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

        let mut used_low_latency = false;
        let mut active_period = if default_period > 0 {
            default_period
        } else {
            fmt.sample_rate / 100
        };

        if period_ok && min_period > 0 {
            if client
                .InitializeSharedAudioStream(
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    min_period,
                    fmt_ptr,
                    None,
                )
                .is_ok()
            {
                used_low_latency = true;
                active_period = min_period;
            }
        }

        if !used_low_latency {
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

        let ev = CreateEventW(None, false, false, None)
            .map_err(|e| format!("CreateEventW failed: {e}"))?;
        let ev_guard = HandleGuard(ev);
        client
            .SetEventHandle(ev_guard.0)
            .map_err(|e| format!("SetEventHandle failed: {e}"))?;

        Ok((client, fmt, active_period, used_low_latency, ev_guard))
    }

    #[inline]
    unsafe fn read_mono_sample(data: *const u8, frame_idx: usize, fmt: StreamFormat) -> f32 {
        let ch = fmt.channels;
        if fmt.is_float && fmt.bits_per_sample == 32 {
            let fptr = data as *const f32;
            let mut sum = 0.0f32;
            for c in 0..ch {
                sum += *fptr.add(frame_idx * ch + c);
            }
            sum / (ch as f32)
        } else if !fmt.is_float && fmt.bits_per_sample == 16 {
            let iptr = data as *const i16;
            let mut sum = 0.0f32;
            for c in 0..ch {
                sum += (*iptr.add(frame_idx * ch + c) as f32) / 32768.0;
            }
            sum / (ch as f32)
        } else {
            0.0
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
        if fmt.is_float && fmt.bits_per_sample == 32 {
            let fptr = data as *mut f32;
            if ch == 1 {
                *fptr.add(frame_idx) = (l + r) * 0.5;
            } else {
                *fptr.add(frame_idx * ch) = l;
                *fptr.add(frame_idx * ch + 1) = r;
                for c in 2..ch {
                    *fptr.add(frame_idx * ch + c) = 0.0;
                }
            }
        } else if !fmt.is_float && fmt.bits_per_sample == 16 {
            let iptr = data as *mut i16;
            let to_i16 = |v: f32| (v.clamp(-1.0, 1.0) * 32767.0) as i16;
            if ch == 1 {
                *iptr.add(frame_idx) = to_i16((l + r) * 0.5);
            } else {
                *iptr.add(frame_idx * ch) = to_i16(l);
                *iptr.add(frame_idx * ch + 1) = to_i16(r);
                for c in 2..ch {
                    *iptr.add(frame_idx * ch + c) = 0;
                }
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
        ) -> Result<MonitorStatus, String> {
            self.stop();
            self.stop_flag.store(false, Ordering::SeqCst);

            let (tx_ready, rx_ready) = std::sync::mpsc::channel::<Result<MonitorStatus, String>>();
            let stop_flag = Arc::clone(&self.stop_flag);
            let params_ref = Arc::clone(&self.params);
            let status_ref = Arc::clone(&self.status);

            let handle = thread::Builder::new()
                .name("kanta-wasapi-render".into())
                .spawn(move || {
                    let _com = ComGuard::init();
                    let _mmcss = MmcssGuard::boost_pro_audio();

                    let init_result = unsafe {
                        let enumerator: IMMDeviceEnumerator =
                            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                                .map_err(|e| format!("MMDeviceEnumerator failed: {e}"))?;
                        let (in_dev, in_label) =
                            resolve_device(&enumerator, eCapture, input_hint.as_deref())?;
                        let (out_dev, out_label) =
                            resolve_device(&enumerator, eRender, output_hint.as_deref())?;

                        let (cap_client, cap_fmt, cap_period, cap_ll, cap_ev) =
                            init_low_latency_client(&in_dev)?;
                        let (ren_client, ren_fmt, ren_period, ren_ll, ren_ev) =
                            init_low_latency_client(&out_dev)?;

                        let cap_service: IAudioCaptureClient = cap_client
                            .GetService()
                            .map_err(|e| format!("GetService(IAudioCaptureClient) failed: {e}"))?;
                        let ren_service: IAudioRenderClient = ren_client
                            .GetService()
                            .map_err(|e| format!("GetService(IAudioRenderClient) failed: {e}"))?;
                        let ren_buf_frames = ren_client
                            .GetBufferSize()
                            .map_err(|e| format!("GetBufferSize failed: {e}"))?;

                        if let Ok(ptr_init) = ren_service.GetBuffer(ren_buf_frames) {
                            let bytes = (ren_buf_frames as usize)
                                * ren_fmt.channels
                                * ((ren_fmt.bits_per_sample as usize) / 8);
                            ptr::write_bytes(ptr_init, 0, bytes);
                            let _ = ren_service.ReleaseBuffer(ren_buf_frames, 0);
                        }

                        Ok::<_, String>((
                            in_label,
                            out_label,
                            cap_client,
                            cap_service,
                            cap_fmt,
                            cap_period,
                            cap_ll,
                            cap_ev,
                            ren_client,
                            ren_service,
                            ren_fmt,
                            ren_period,
                            ren_ll,
                            ren_ev,
                            ren_buf_frames,
                        ))
                    };

                    let (
                        in_label,
                        out_label,
                        cap_client,
                        cap_service,
                        cap_fmt,
                        cap_period,
                        cap_ll,
                        cap_ev,
                        ren_client,
                        ren_service,
                        ren_fmt,
                        ren_period,
                        ren_ll,
                        ren_ev,
                        ren_buf_frames,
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
                    let ren_ms = (ren_period as f32 / ren_fmt.sample_rate.max(1) as f32) * 1000.0;
                    let est_rt_ms = ((cap_ms + ren_ms * 1.6) * 10.0).round() / 10.0;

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
                        error: None,
                    };
                    if let Ok(mut st) = status_ref.lock() {
                        *st = live_status.clone();
                    }

                    let target_fill = (ren_period as usize).max(cap_period as usize) * 2;
                    let max_fill = target_fill * 3;
                    let rb_cap = (max_fill * 4).max(4096);
                    let rb = HeapRb::<f32>::new(rb_cap);
                    let (mut prod, mut cons) = rb.split();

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
                    let ren_sr = ren_fmt.sample_rate;
                    let cap_thread = thread::Builder::new()
                        .name("kanta-wasapi-capture".into())
                        .spawn(move || {
                            let _com_cap = ComGuard::init();
                            let _mmcss_cap = MmcssGuard::boost_pro_audio();
                            let ratio = (cap_fmt.sample_rate as f64) / (ren_sr as f64);
                            let needs_resample = cap_fmt.sample_rate != ren_sr;
                            let mut prev_sample = 0.0f32;
                            let mut frac_pos = 0.0f64;

                            while !cap_stop.load(Ordering::Relaxed) {
                                let wait = unsafe { WaitForSingleObject(send_cap.event.0, 60) };
                                if cap_stop.load(Ordering::Relaxed) {
                                    break;
                                }
                                if wait != WAIT_OBJECT_0 {
                                    continue;
                                }

                                loop {
                                    let packet = unsafe { send_cap.service.GetNextPacketSize() }
                                        .unwrap_or(0);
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
                                    if res.is_err() {
                                        break;
                                    }

                                    let is_silent =
                                        (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0
                                            || data_ptr.is_null();

                                    if !needs_resample {
                                        for i in 0..(frames as usize) {
                                            let s = if is_silent {
                                                0.0
                                            } else {
                                                unsafe { read_mono_sample(data_ptr, i, cap_fmt) }
                                            };
                                            let _ = prod.try_push(s);
                                        }
                                    } else {
                                        for i in 0..(frames as usize) {
                                            let cur = if is_silent {
                                                0.0
                                            } else {
                                                unsafe { read_mono_sample(data_ptr, i, cap_fmt) }
                                            };
                                            while frac_pos < 1.0 {
                                                let interp = prev_sample
                                                    + (cur - prev_sample) * (frac_pos as f32);
                                                let _ = prod.try_push(interp);
                                                frac_pos += ratio;
                                            }
                                            frac_pos -= 1.0;
                                            prev_sample = cur;
                                        }
                                    }

                                    let _ = unsafe { send_cap.service.ReleaseBuffer(frames) };
                                }
                            }
                            let _ = unsafe { send_cap.client.Stop() };
                        })
                        .ok();

                    let mut dsp = VocalDspChain::new(ren_fmt.sample_rate);
                    let mut last_sample = 0.0f32;

                    while !stop_flag.load(Ordering::Relaxed) {
                        let wait = unsafe { WaitForSingleObject(ren_ev.0, 60) };
                        if stop_flag.load(Ordering::Relaxed) {
                            break;
                        }
                        if wait != WAIT_OBJECT_0 {
                            continue;
                        }

                        let padding = unsafe { ren_client.GetCurrentPadding() }.unwrap_or(0);
                        let avail = ren_buf_frames.saturating_sub(padding);
                        if avail == 0 {
                            continue;
                        }

                        let occ = cons.occupied_len();
                        if occ > max_fill + (avail as usize) {
                            let drop_count = occ - target_fill;
                            cons.skip(drop_count);
                        }

                        let ptr_out = match unsafe { ren_service.GetBuffer(avail) } {
                            Ok(p) => p,
                            Err(_) => break,
                        };

                        let p_guard = params_ref.load();
                        dsp.prepare_block(&p_guard);

                        for i in 0..(avail as usize) {
                            let mono = match cons.try_pop() {
                                Some(s) => {
                                    last_sample = s;
                                    s
                                }
                                None => {
                                    last_sample *= 0.96;
                                    last_sample
                                }
                            };
                            let (l, r) = dsp.process_sample(mono, &p_guard);
                            unsafe { write_stereo_frame(ptr_out, i, ren_fmt, l, r) };
                        }

                        let _ = unsafe { ren_service.ReleaseBuffer(avail, 0) };
                    }

                    let _ = unsafe { ren_client.Stop() };
                    stop_flag.store(true, Ordering::SeqCst);
                    if let Some(ch) = cap_thread {
                        let _ = ch.join();
                    }
                    if let Ok(mut st) = status_ref.lock() {
                        st.running = false;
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