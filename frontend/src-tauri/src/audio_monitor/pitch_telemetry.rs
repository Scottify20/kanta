use std::f32::consts::{PI, SQRT_2};

use ringbuf::traits::Consumer;

use super::params::{NativePitchTelemetryFrame, PitchTelemetryConfig};

const MIN_DETECT_HZ: f32 = 60.0;
const MAX_DETECT_HZ: f32 = 1150.0;
const MIN_VOICED_HZ: f32 = 65.0;
const MAX_VOICED_HZ: f32 = 1100.0;
const MIN_VOICED_CLARITY: f32 = 0.48;
const SILENCE_RMS_THRESHOLD: f32 = 0.0010;
const MAX_KEY_MAXIMA: usize = 64;

#[inline]
fn flush_denormal(x: f32) -> f32 {
    if x.abs() < 1e-20 {
        0.0
    } else {
        x
    }
}

#[derive(Clone, Copy)]
struct DcBlocker {
    r: f32,
    prev_x: f32,
    prev_y: f32,
}

impl DcBlocker {
    fn new(sr: f32, cutoff_hz: f32) -> Self {
        let r = (1.0 - (2.0 * PI * cutoff_hz / sr.max(1.0))).clamp(0.9, 0.9995);
        Self {
            r,
            prev_x: 0.0,
            prev_y: 0.0,
        }
    }

    fn reset(&mut self) {
        self.prev_x = 0.0;
        self.prev_y = 0.0;
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = x - self.prev_x + self.r * self.prev_y;
        self.prev_x = x;
        self.prev_y = flush_denormal(y);
        self.prev_y
    }
}

#[derive(Clone, Copy)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl Biquad {
    fn highpass(sr: f32, freq_hz: f32, q: f32) -> Self {
        let f = freq_hz.clamp(10.0, sr * 0.45);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 + cos_w) * 0.5) / a0,
            b1: -(1.0 + cos_w) / a0,
            b2: ((1.0 + cos_w) * 0.5) / a0,
            a1: (-2.0 * cos_w) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn lowpass(sr: f32, freq_hz: f32, q: f32) -> Self {
        let f = freq_hz.clamp(40.0, sr * 0.45);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 - cos_w) * 0.5) / a0,
            b1: (1.0 - cos_w) / a0,
            b2: ((1.0 - cos_w) * 0.5) / a0,
            a1: (-2.0 * cos_w) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = flush_denormal(self.b1 * x - self.a1 * y + self.z2);
        self.z2 = flush_denormal(self.b2 * x - self.a2 * y);
        y
    }
}

#[inline]
fn hz_to_midi(hz: f32) -> f32 {
    69.0 + 12.0 * (hz.max(1e-6) / 440.0).log2()
}

/// Platform-independent, allocation-free McLeod Pitch Method (NSDF) + HNR + vocal-band analyzer.
///
/// All scratch buffers are pre-allocated in `new()` so `push_sample()` and `drain_ringbuf()`
/// perform zero heap allocations at runtime.
pub struct PitchAnalyzer {
    sample_rate: u32,
    decim: usize,
    ds_sr: f32,
    window_samples: usize,
    hop_samples: usize,
    ds_len: usize,
    fast_ds_len: usize,
    tau_max: usize,

    dc_blocker: DcBlocker,
    vocal_hpf: Biquad,
    vocal_lpf: Biquad,
    pitch_hpf: Biquad,
    pitch_lpf: Biquad,

    dc_ring: Vec<f32>,
    vocal_ring: Vec<f32>,
    pitch_ring: Vec<f32>,
    ds_buf: Vec<f32>,
    seg_buf: Vec<f32>,
    sq_prefix: Vec<f64>,
    nsdf_buf: Vec<f32>,

    write_idx: usize,
    filled_samples: usize,
    hop_counter: usize,
    prev_midi: Option<f32>,
    unvoiced_streak: u32,
    unvoiced_reset_frames: u32,
    seq: u64,
}

impl PitchAnalyzer {
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000);
        let sr_f = sr as f32;
        let decim = if sr >= 64_000 {
            4
        } else if sr >= 32_000 {
            2
        } else {
            1
        };
        let ds_sr = sr_f / (decim as f32);

        let hop_samples = ((sr_f * 0.008).round() as usize).max(64);
        let hop_ms = (hop_samples as f32 / sr_f) * 1000.0;
        let unvoiced_reset_frames = ((160.0 / hop_ms.max(1.0)).round() as u32).max(6);
        let target_win = (sr_f * 0.0427).round() as usize;
        let min_win = if sr >= 44_100 { 2048 } else { 512 };
        let raw_win = target_win.max(min_win).clamp(512, 4096);
        let window_samples = ((raw_win + decim - 1) / decim) * decim;

        let ds_len = window_samples / decim;
        let fast_ds_len = ((ds_sr * 0.024).round() as usize).clamp(128, ds_len);
        let tau_min = ((ds_sr / MAX_DETECT_HZ).floor() as usize).max(4);
        let tau_max = ((ds_sr / MIN_DETECT_HZ).ceil() as usize)
            .min(ds_len.saturating_sub(16))
            .max(tau_min + 2);

        let q = SQRT_2 * 0.5;
        Self {
            sample_rate: sr,
            decim,
            ds_sr,
            window_samples,
            hop_samples,
            ds_len,
            fast_ds_len,
            tau_max,

            dc_blocker: DcBlocker::new(sr_f, 20.0),
            vocal_hpf: Biquad::highpass(sr_f, 120.0, q),
            vocal_lpf: Biquad::lowpass(sr_f, 3500.0, q),
            pitch_hpf: Biquad::highpass(sr_f, 65.0, q),
            pitch_lpf: Biquad::lowpass(sr_f, 3200.0, q),

            dc_ring: vec![0.0; window_samples],
            vocal_ring: vec![0.0; window_samples],
            pitch_ring: vec![0.0; window_samples],
            ds_buf: vec![0.0; ds_len],
            seg_buf: vec![0.0; ds_len],
            sq_prefix: vec![0.0; ds_len + 1],
            nsdf_buf: vec![0.0; tau_max + 2],

            write_idx: 0,
            filled_samples: 0,
            hop_counter: 0,
            prev_midi: None,
            unvoiced_streak: 0,
            unvoiced_reset_frames,
            seq: 0,
        }
    }

    pub fn hop_samples(&self) -> usize {
        self.hop_samples
    }

    pub fn window_latency_ms(&self) -> f32 {
        0.5 * (self.window_samples as f32 / self.sample_rate as f32) * 1000.0
    }

    pub fn reset(&mut self) {
        self.dc_blocker.reset();
        self.vocal_hpf.reset();
        self.vocal_lpf.reset();
        self.pitch_hpf.reset();
        self.pitch_lpf.reset();
        self.dc_ring.fill(0.0);
        self.vocal_ring.fill(0.0);
        self.pitch_ring.fill(0.0);
        self.ds_buf.fill(0.0);
        self.seg_buf.fill(0.0);
        self.sq_prefix.fill(0.0);
        self.nsdf_buf.fill(0.0);
        self.write_idx = 0;
        self.filled_samples = 0;
        self.hop_counter = 0;
        self.prev_midi = None;
        self.unvoiced_streak = 0;
    }

    pub fn push_sample(
        &mut self,
        sample: f32,
        config: &PitchTelemetryConfig,
        timestamp_ms: f64,
        base_capture_latency_ms: f32,
    ) -> Option<NativePitchTelemetryFrame> {
        let clean = if sample.is_finite() { sample } else { 0.0 };
        let dc_s = self.dc_blocker.process(clean);
        let voc_s = self.vocal_lpf.process(self.vocal_hpf.process(dc_s));
        let pitch_s = self.pitch_lpf.process(self.pitch_hpf.process(dc_s));

        let idx = self.write_idx;
        self.dc_ring[idx] = dc_s;
        self.vocal_ring[idx] = voc_s;
        self.pitch_ring[idx] = pitch_s;

        self.write_idx = idx + 1;
        if self.write_idx >= self.window_samples {
            self.write_idx = 0;
        }
        if self.filled_samples < self.window_samples {
            self.filled_samples += 1;
        }
        self.hop_counter += 1;

        if self.filled_samples >= self.window_samples && self.hop_counter >= self.hop_samples {
            self.hop_counter -= self.hop_samples;
            Some(self.analyze_current_window(config, timestamp_ms, base_capture_latency_ms))
        } else {
            None
        }
    }

    pub fn drain_ringbuf<C, F>(
        &mut self,
        cons: &mut C,
        config: &PitchTelemetryConfig,
        timestamp_ms: f64,
        base_capture_latency_ms: f32,
        mut emit: F,
    ) where
        C: Consumer<Item = f32>,
        F: FnMut(NativePitchTelemetryFrame),
    {
        let mut chunk = [0.0_f32; 256];
        let sr_f = self.sample_rate as f32;
        loop {
            let n = cons.pop_slice(&mut chunk);
            if n == 0 {
                break;
            }
            let remaining = cons.occupied_len();
            let remaining_ms = (remaining as f32 / sr_f) * 1000.0;
            let chunk_ms = (n as f32 / sr_f) * 1000.0;
            for (i, &s) in chunk[..n].iter().enumerate() {
                let samples_left_in_chunk = (n - 1 - i) as f32;
                let sample_backlog_ms = remaining_ms + (samples_left_in_chunk / sr_f) * 1000.0;
                let sample_ts = timestamp_ms - chunk_ms as f64 + ((i + 1) as f64 / sr_f as f64) * 1000.0;
                if let Some(frame) = self.push_sample(
                    s,
                    config,
                    sample_ts.max(0.0),
                    base_capture_latency_ms + sample_backlog_ms,
                ) {
                    emit(frame);
                }
            }
        }
    }

    fn analyze_current_window(
        &mut self,
        config: &PitchTelemetryConfig,
        timestamp_ms: f64,
        base_capture_latency_ms: f32,
    ) -> NativePitchTelemetryFrame {
        self.seq = self.seq.wrapping_add(1);
        let capture_latency_ms = (base_capture_latency_ms + self.window_latency_ms()).clamp(10.0, 180.0);

        let win = self.window_samples;
        let start = self.write_idx;
        let mut full_energy = 0.0_f64;
        let mut vocal_energy = 0.0_f64;
        let mut peak = 0.0_f32;

        // 1. RMS, peak, and vocal-band energy ratio in a single pass.
        for i in 0..win {
            let idx = (start + i) % win;
            let d = self.dc_ring[idx];
            let v = self.vocal_ring[idx];
            full_energy += (d as f64) * (d as f64);
            vocal_energy += (v as f64) * (v as f64);
            let a = d.abs();
            if a > peak {
                peak = a;
            }
        }

        let rms = (full_energy / (win as f64)).sqrt() as f32;
        let rms_db = if rms > 1e-6 {
            (20.0 * rms.log10()).clamp(-96.0, 0.0)
        } else {
            -96.0
        };
        let vocal_band_ratio = if full_energy > 1e-12 {
            (vocal_energy / full_energy).clamp(0.0, 1.0) as f32
        } else {
            0.0
        };

        // Fast silence short-circuit.
        if rms < SILENCE_RMS_THRESHOLD {
            self.unvoiced_streak = self.unvoiced_streak.saturating_add(1);
            if self.unvoiced_streak > self.unvoiced_reset_frames {
                self.prev_midi = None;
            }
            return NativePitchTelemetryFrame {
                seq: self.seq,
                timestamp_ms,
                capture_latency_ms,
                f0_hz: 0.0,
                midi_note: None,
                clarity: 0.0,
                rms_db,
                peak,
                hnr_db: -12.0,
                vocal_band_ratio,
                voiced: false,
            };
        }

        // 2. Unwrap & boxcar-decimate pitch_ring into ds_buf (keep raw so each sub-window subtracts its own mean).
        let decim = self.decim;
        let ds_len = self.ds_len;
        let inv_decim = 1.0 / (decim as f32);
        for i in 0..ds_len {
            let base = i * decim;
            let mut sum = 0.0_f32;
            for k in 0..decim {
                sum += self.pitch_ring[(start + base + k) % win];
            }
            self.ds_buf[i] = sum * inv_decim;
        }

        let prior = match (config.min_midi, config.max_midi) {
            (Some(lo), Some(hi)) if lo.is_finite() && hi.is_finite() && hi > lo => Some((lo, hi)),
            _ => None,
        };

        // 3. Adaptive two-stage MPM: crisp 24 ms sub-window first for >= 145 Hz singing & rapid alternations,
        // falling back cleanly to full 42.7 ms window for low bass and soft/breathy frames.
        let mut used_fast = false;
        let mut est_hz = 0.0_f32;
        let mut clarity = 0.0_f32;
        let mut max_peak = 0.0_f32;

        if self.fast_ds_len < ds_len && self.prev_midi.map_or(true, |m| m >= 49.0) {
            let (f_hz, f_cl, f_mp) = self.analyze_nsdf_slice(
                ds_len - self.fast_ds_len,
                self.fast_ds_len,
                135.0,
                MAX_DETECT_HZ,
                prior,
            );
            if f_cl >= 0.68 && f_hz >= 145.0 && f_hz <= MAX_VOICED_HZ {
                est_hz = f_hz;
                clarity = f_cl;
                max_peak = f_mp;
                used_fast = true;
            }
        }

        if !used_fast {
            let (hz, cl, mp) =
                self.analyze_nsdf_slice(0, ds_len, MIN_DETECT_HZ, MAX_DETECT_HZ, prior);
            est_hz = hz;
            clarity = cl;
            max_peak = mp;
        }

        let win_lat_ms = if used_fast {
            0.5 * ((self.fast_ds_len * self.decim) as f32 / self.sample_rate as f32) * 1000.0
        } else {
            self.window_latency_ms()
        };
        let capture_latency_ms = (base_capture_latency_ms + win_lat_ms).clamp(8.0, 180.0);

        let voiced = clarity >= MIN_VOICED_CLARITY && est_hz >= MIN_VOICED_HZ && est_hz <= MAX_VOICED_HZ;
        if voiced {
            self.unvoiced_streak = 0;
            self.prev_midi = Some(hz_to_midi(est_hz));
        } else {
            self.unvoiced_streak = self.unvoiced_streak.saturating_add(1);
            if self.unvoiced_streak > self.unvoiced_reset_frames {
                self.prev_midi = None;
            }
        }

        let hnr_r = if voiced {
            clarity
        } else {
            max_peak
        };
        let hnr_db = if hnr_r > 0.01 {
            let r = hnr_r.clamp(0.001, 0.99975);
            (10.0 * (r / (1.0 - r)).log10()).clamp(-12.0, 36.0)
        } else {
            -12.0
        };

        let (f0_hz, midi_note) = if voiced {
            (est_hz, Some(hz_to_midi(est_hz)))
        } else {
            (0.0, None)
        };

        NativePitchTelemetryFrame {
            seq: self.seq,
            timestamp_ms,
            capture_latency_ms,
            f0_hz,
            midi_note,
            clarity,
            rms_db,
            peak,
            hnr_db,
            vocal_band_ratio,
            voiced,
        }
    }

    fn analyze_nsdf_slice(
        &mut self,
        ds_offset: usize,
        seg_len: usize,
        min_hz: f32,
        max_hz: f32,
        prior: Option<(f32, f32)>,
    ) -> (f32, f32, f32) {
        let mut mean = 0.0_f64;
        for i in 0..seg_len {
            mean += self.ds_buf[ds_offset + i] as f64;
        }
        let mean_f32 = (mean / (seg_len as f64)) as f32;

        self.sq_prefix[0] = 0.0;
        for i in 0..seg_len {
            let v = self.ds_buf[ds_offset + i] - mean_f32;
            self.seg_buf[i] = v;
            let vf = v as f64;
            self.sq_prefix[i + 1] = self.sq_prefix[i] + vf * vf;
        }
        let total_e = self.sq_prefix[seg_len];
        let tau_min = ((self.ds_sr / max_hz).floor() as usize).max(4);
        let tau_max = ((self.ds_sr / min_hz).ceil() as usize)
            .min(seg_len.saturating_sub(16))
            .min(self.tau_max)
            .max(tau_min + 2);

        let seg = &self.seg_buf[..seg_len];
        let sq_pre = &self.sq_prefix[..=seg_len];
        for tau in 0..=tau_max {
            let limit = seg_len - tau;
            let mut acf = 0.0_f64;
            for j in 0..limit {
                acf += (seg[j] as f64) * (seg[j + tau] as f64);
            }
            let m = sq_pre[limit] + (total_e - sq_pre[tau]);
            self.nsdf_buf[tau] = if m > 1e-12 {
                ((2.0 * acf) / m).clamp(-1.0, 1.0) as f32
            } else {
                0.0
            };
        }

        let nsdf = &self.nsdf_buf[..=tau_max];
        let mut tau_idx = 0usize;
        while tau_idx < tau_max && nsdf[tau_idx] > 0.0 {
            tau_idx += 1;
        }

        let mut maxima = [(0.0_f32, 0.0_f32); MAX_KEY_MAXIMA];
        let mut maxima_count = 0usize;
        let mut max_peak = 0.0_f32;

        while tau_idx < tau_max {
            while tau_idx < tau_max && nsdf[tau_idx] <= 0.0 {
                tau_idx += 1;
            }
            if tau_idx >= tau_max {
                break;
            }

            let mut best_idx = tau_idx;
            let mut best_val = nsdf[tau_idx];
            while tau_idx < tau_max && nsdf[tau_idx] > 0.0 {
                if nsdf[tau_idx] > best_val {
                    best_val = nsdf[tau_idx];
                    best_idx = tau_idx;
                }
                tau_idx += 1;
            }

            if best_idx < tau_min || best_idx >= tau_max {
                continue;
            }

            let (refined_tau, refined_val) = if best_idx > 0 && best_idx + 1 <= tau_max {
                let y0 = nsdf[best_idx - 1];
                let y1 = nsdf[best_idx];
                let y2 = nsdf[best_idx + 1];
                let denom = y0 - 2.0 * y1 + y2;
                let delta = if denom.abs() > 1e-9 {
                    (0.5 * (y0 - y2) / denom).clamp(-0.5, 0.5)
                } else {
                    0.0
                };
                (
                    best_idx as f32 + delta,
                    (y1 - 0.25 * (y0 - y2) * delta).clamp(-1.0, 1.0),
                )
            } else {
                (best_idx as f32, best_val)
            };

            if refined_tau <= 0.0 {
                continue;
            }
            let est_hz = self.ds_sr / refined_tau;
            if est_hz >= min_hz && est_hz <= max_hz {
                if refined_val > max_peak {
                    max_peak = refined_val;
                }
                if maxima_count < MAX_KEY_MAXIMA {
                    maxima[maxima_count] = (refined_tau, refined_val);
                    maxima_count += 1;
                }
            }
        }

        let mut selected: Option<(f32, f32)> = None;
        if maxima_count > 0 && max_peak > 0.0 {
            let thresh = 0.84 * max_peak;
            let first_strong = maxima[..maxima_count]
                .iter()
                .copied()
                .find(|&(_, v)| v >= 0.82 * max_peak);
            let mut best_score = f32::NEG_INFINITY;

            for (idx, &(tau, val)) in maxima[..maxima_count].iter().enumerate() {
                if val < thresh {
                    continue;
                }
                if let Some((fs_tau, fs_val)) = first_strong {
                    if tau > fs_tau * 1.45 {
                        let ratio = tau / fs_tau;
                        let nearest_int = ratio.round();
                        if nearest_int >= 2.0
                            && (ratio - nearest_int).abs() < 0.07
                            && val <= fs_val + 0.015
                        {
                            continue;
                        }
                    }
                }

                let midi = hz_to_midi(self.ds_sr / tau);
                let mut score = val - 0.028 * (idx as f32);

                if let Some(prev) = self.prev_midi {
                    let dist = (midi - prev).abs();
                    if dist <= 3.5 {
                        score += 0.055 * (1.0 - dist / 3.5);
                    }
                }

                if let Some((min_m, max_m)) = prior {
                    let soft_min = min_m - 2.0;
                    let soft_max = max_m + 2.0;
                    if midi < soft_min {
                        score -= 0.025 * (soft_min - midi).min(12.0);
                    } else if midi > soft_max {
                        score -= 0.025 * (midi - soft_max).min(12.0);
                    }
                }

                if score > best_score {
                    best_score = score;
                    selected = Some((tau, val));
                }
            }

            if selected.is_none() {
                selected = first_strong;
            }
        }

        match selected {
            Some((tau, val)) => (self.ds_sr / tau, val.clamp(0.0, 1.0), max_peak),
            None => (0.0, 0.0, max_peak),
        }
    }
}

#[cfg(test)]
mod tests {
    use ringbuf::{
        traits::{Producer, Split},
        HeapRb,
    };

    use super::*;

    fn analyze_signal(
        samples: &[f32],
        sr: u32,
        config: PitchTelemetryConfig,
    ) -> Vec<NativePitchTelemetryFrame> {
        let mut analyzer = PitchAnalyzer::new(sr);
        let mut frames = Vec::new();
        for (i, &s) in samples.iter().enumerate() {
            let ts = (i as f64 / sr as f64) * 1000.0;
            if let Some(frame) = analyzer.push_sample(s, &config, ts, 6.0) {
                frames.push(frame);
            }
        }
        frames
    }

    fn synth_sine(freq_hz: f32, sr: u32, duration_s: f32, amp: f32) -> Vec<f32> {
        let n = (sr as f32 * duration_s).round() as usize;
        (0..n)
            .map(|i| amp * (2.0 * PI * freq_hz * (i as f32 / sr as f32)).sin())
            .collect()
    }

    fn median_f32(values: &mut [f32]) -> f32 {
        values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        values[values.len() / 2]
    }

    #[test]
    fn sine_pitch_accuracy_across_ranges_48k_and_44k1() {
        let freqs = [
            82.41_f32, // E2
            110.0,     // A2
            146.83,    // D3
            220.0,     // A3
            293.66,    // D4
            440.0,     // A4
            523.25,    // C5
            783.99,    // G5
        ];

        for &sr in &[48_000_u32, 44_100_u32] {
            for &freq in &freqs {
                let sig = synth_sine(freq, sr, 0.35, 0.5);
                let frames = analyze_signal(&sig, sr, PitchTelemetryConfig::default());
                let settled: Vec<_> = frames.into_iter().skip(3).collect();
                assert!(!settled.is_empty(), "expected frames for {freq} Hz @ {sr}");

                let target_midi = hz_to_midi(freq);
                for f in &settled {
                    assert!(f.voiced, "expected voiced for {freq} Hz @ {sr}, clarity={}", f.clarity);
                    assert!(f.clarity > 0.9, "low clarity {} for {freq} Hz @ {sr}", f.clarity);
                    let err_cents = (f.midi_note.unwrap() - target_midi).abs() * 100.0;
                    assert!(
                        err_cents < 10.0,
                        "pitch error {err_cents:.2}¢ for {freq} Hz @ {sr} (got {} Hz)",
                        f.f0_hz
                    );
                }
            }
        }
    }

    #[test]
    fn vibrato_center_tracking_without_octave_jumps() {
        let sr = 48_000_u32;
        let duration_s = 1.2_f32;
        let n = (sr as f32 * duration_s).round() as usize;
        let mut phase = 0.0_f64;
        let mut sig = Vec::with_capacity(n);
        for i in 0..n {
            let t = i as f64 / sr as f64;
            let cents_mod = 50.0 * (2.0 * std::f64::consts::PI * 5.5 * t).sin();
            let f = 220.0 * 2.0_f64.powf(cents_mod / 1200.0);
            phase += 2.0 * std::f64::consts::PI * f / sr as f64;
            sig.push(0.5 * phase.sin() as f32);
        }

        let frames = analyze_signal(&sig, sr, PitchTelemetryConfig::default());
        let mut midis: Vec<f32> = frames
            .iter()
            .skip(3)
            .filter_map(|f| f.midi_note)
            .collect();
        assert!(midis.len() > 20, "expected >= 20 voiced vibrato frames");
        for &m in &midis {
            assert!((m - 57.0).abs() < 1.5, "octave jump detected: midi={m}");
        }
        let med = median_f32(&mut midis);
        assert!(
            (med - 57.0).abs() * 100.0 < 10.0,
            "vibrato median {med} drifted from MIDI 57.0"
        );
    }

    #[test]
    fn soft_vocal_range_prior_disambiguates_octave() {
        let sr = 48_000_u32;
        let n = (sr as f32 * 0.4).round() as usize;
        // A3 (220 Hz, MIDI 57) with dominant 2nd harmonic A4 (440 Hz, MIDI 69).
        let sig: Vec<f32> = (0..n)
            .map(|i| {
                let t = i as f32 / sr as f32;
                0.35 * (2.0 * PI * 220.0 * t).sin() + 1.0 * (2.0 * PI * 440.0 * t).sin()
            })
            .map(|s| s * 0.4)
            .collect();

        let cfg = PitchTelemetryConfig {
            enabled: true,
            min_midi: Some(40.0),
            max_midi: Some(62.0),
        };
        let frames = analyze_signal(&sig, sr, cfg);
        let settled: Vec<_> = frames.into_iter().skip(3).collect();
        assert!(!settled.is_empty());
        for f in settled {
            assert!(f.voiced);
            let midi = f.midi_note.unwrap();
            assert!(
                (midi - 57.0).abs() <= 0.25,
                "expected soft prior to lock onto A3 (MIDI 57), got {midi} ({} Hz)",
                f.f0_hz
            );
        }
    }

    #[test]
    fn hnr_and_vocal_band_distinguish_voice_from_noise_and_rumble() {
        let sr = 48_000_u32;
        let n = (sr as f32 * 0.45).round() as usize;

        // 1. Harmonic voiced tone (220 Hz + harmonics).
        let voiced_sig: Vec<f32> = (0..n)
            .map(|i| {
                let t = i as f32 / sr as f32;
                0.3 * ((2.0 * PI * 220.0 * t).sin()
                    + 0.45 * (2.0 * PI * 440.0 * t).sin()
                    + 0.25 * (2.0 * PI * 660.0 * t).sin())
            })
            .collect();
        let voiced_frames = analyze_signal(&voiced_sig, sr, PitchTelemetryConfig::default());
        let last_v = voiced_frames.last().unwrap();
        assert!(last_v.voiced);
        assert!(last_v.hnr_db > 12.0, "expected voiced HNR > 12 dB, got {}", last_v.hnr_db);
        assert!(
            last_v.vocal_band_ratio > 0.75,
            "expected voiced vocal_band_ratio > 0.75, got {}",
            last_v.vocal_band_ratio
        );

        // 2. Deterministic PRNG white noise.
        let mut seed = 0x1234_5678_u32;
        let noise_sig: Vec<f32> = (0..n)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                ((seed as f32 / u32::MAX as f32) * 2.0 - 1.0) * 0.25
            })
            .collect();
        let noise_frames = analyze_signal(&noise_sig, sr, PitchTelemetryConfig::default());
        let settled_n: Vec<_> = noise_frames.into_iter().skip(3).collect();
        assert!(!settled_n.is_empty());
        let avg_hnr = settled_n.iter().map(|f| f.hnr_db).sum::<f32>() / settled_n.len() as f32;
        let avg_vbr =
            settled_n.iter().map(|f| f.vocal_band_ratio).sum::<f32>() / settled_n.len() as f32;
        assert!(avg_hnr < 3.0, "expected noise HNR < 3 dB, got {avg_hnr}");
        assert!(avg_vbr < 0.35, "expected noise vocal_band_ratio < 0.35, got {avg_vbr}");

        // 3. 50 Hz low-frequency rumble.
        let rumble_sig = synth_sine(50.0, sr, 0.45, 0.4);
        let rumble_frames = analyze_signal(&rumble_sig, sr, PitchTelemetryConfig::default());
        let settled_r: Vec<_> = rumble_frames.into_iter().skip(3).collect();
        assert!(!settled_r.is_empty());
        for f in settled_r {
            assert!(!f.voiced, "50 Hz rumble must be unvoiced, got {} Hz", f.f0_hz);
            assert!(
                f.vocal_band_ratio < 0.20,
                "expected rumble vocal_band_ratio < 0.20, got {}",
                f.vocal_band_ratio
            );
        }
    }

    #[test]
    fn ringbuf_wrap_around_streams_continuous_d4() {
        let sr = 48_000_u32;
        let sig = synth_sine(293.66, sr, 1.0, 0.5);
        let rb = HeapRb::<f32>::new(1024);
        let (mut prod, mut cons) = rb.split();
        let mut analyzer = PitchAnalyzer::new(sr);
        let cfg = PitchTelemetryConfig::default();
        let chunk_sizes = [137usize, 251, 509];
        let mut offset = 0usize;
        let mut step = 0usize;
        let mut frames = Vec::new();

        while offset < sig.len() {
            let take = chunk_sizes[step % chunk_sizes.len()].min(sig.len() - offset);
            step += 1;
            let pushed = prod.push_slice(&sig[offset..offset + take]);
            assert_eq!(pushed, take);
            offset += take;
            let ts = (offset as f64 / sr as f64) * 1000.0;
            analyzer.drain_ringbuf(&mut cons, &cfg, ts, 5.0, |f| frames.push(f));
        }

        let target_midi = hz_to_midi(293.66);
        let settled: Vec<_> = frames.into_iter().skip(3).collect();
        assert!(settled.len() >= 40, "expected continuous frames, got {}", settled.len());
        for f in settled {
            assert!(f.voiced);
            let err_cents = (f.midi_note.unwrap() - target_midi).abs() * 100.0;
            assert!(err_cents < 10.0, "wrap-around D4 error {err_cents:.2}¢");
        }
    }

    #[test]
    fn pure_sine_octave_leaps_with_mismatched_prior_never_fold_or_stick() {
        let sr = 48_000_u32;
        let seg_midis = [60.0_f32, 72.0, 71.0, 60.0, 76.0, 55.0];
        let seg_s = 0.35_f32;
        let seg_n = (sr as f32 * seg_s).round() as usize;
        let mut sig = Vec::with_capacity(seg_n * seg_midis.len());
        let mut phase = 0.0_f64;

        for &m in &seg_midis {
            let hz = 440.0_f64 * 2.0_f64.powf(((m - 69.0) / 12.0) as f64);
            for _ in 0..seg_n {
                phase += 2.0 * std::f64::consts::PI * hz / sr as f64;
                sig.push(0.45 * phase.sin() as f32);
            }
        }

        let cfg = PitchTelemetryConfig {
            enabled: true,
            min_midi: Some(45.0),
            max_midi: Some(66.0),
        };
        let frames = analyze_signal(&sig, sr, cfg);
        for (seg_idx, &target_midi) in seg_midis.iter().enumerate() {
            let t0 = seg_idx as f64 * seg_s as f64 * 1000.0 + 90.0;
            let t1 = (seg_idx + 1) as f64 * seg_s as f64 * 1000.0 - 40.0;
            let settled: Vec<_> = frames
                .iter()
                .filter(|f| f.timestamp_ms >= t0 && f.timestamp_ms <= t1)
                .collect();
            assert!(!settled.is_empty(), "expected settled frames in segment {seg_idx}");
            for f in settled {
                assert!(
                    f.voiced,
                    "expected voiced in segment {seg_idx} (MIDI {target_midi}) at {} ms",
                    f.timestamp_ms
                );
                let err_cents = (f.midi_note.unwrap() - target_midi).abs() * 100.0;
                assert!(
                    err_cents < 15.0,
                    "segment {seg_idx} target={target_midi} got={} (err={err_cents:.1}¢) at {} ms",
                    f.midi_note.unwrap(),
                    f.timestamp_ms
                );
            }
        }
    }

    #[test]
    fn bright_harmonic_leaps_track_true_fundamental() {
        let sr = 48_000_u32;
        let seg_midis = [60.0_f32, 72.0, 71.0, 60.0, 76.0, 55.0];
        let seg_s = 0.35_f32;
        let seg_n = (sr as f32 * seg_s).round() as usize;
        let mut sig = Vec::with_capacity(seg_n * seg_midis.len());
        let mut phase = 0.0_f64;

        for &m in &seg_midis {
            let hz = 440.0_f64 * 2.0_f64.powf(((m - 69.0) / 12.0) as f64);
            for _ in 0..seg_n {
                phase += 2.0 * std::f64::consts::PI * hz / sr as f64;
                let sample =
                    0.7 * phase.sin() + 1.0 * (2.0 * phase).sin() + 0.35 * (3.0 * phase).sin();
                sig.push((0.25 * sample) as f32);
            }
        }

        let cfg = PitchTelemetryConfig {
            enabled: true,
            min_midi: Some(45.0),
            max_midi: Some(66.0),
        };
        let frames = analyze_signal(&sig, sr, cfg);
        for (seg_idx, &target_midi) in seg_midis.iter().enumerate() {
            let t0 = seg_idx as f64 * seg_s as f64 * 1000.0 + 90.0;
            let t1 = (seg_idx + 1) as f64 * seg_s as f64 * 1000.0 - 40.0;
            let settled: Vec<_> = frames
                .iter()
                .filter(|f| f.timestamp_ms >= t0 && f.timestamp_ms <= t1)
                .collect();
            assert!(!settled.is_empty(), "expected settled frames in segment {seg_idx}");
            for f in settled {
                assert!(
                    f.voiced,
                    "expected voiced in harmonic segment {seg_idx} (MIDI {target_midi}) at {} ms",
                    f.timestamp_ms
                );
                let err_cents = (f.midi_note.unwrap() - target_midi).abs() * 100.0;
                assert!(
                    err_cents < 15.0,
                    "harmonic segment {seg_idx} target={target_midi} got={} (err={err_cents:.1}¢) at {} ms",
                    f.midi_note.unwrap(),
                    f.timestamp_ms
                );
            }
        }
    }

    #[test]
    fn rapid_short_note_run_tracks_all_bars_with_low_latency() {
        let seg_midis = [60.0_f32, 62.0, 64.0, 67.0, 69.0, 67.0, 64.0, 60.0, 72.0, 60.0];
        let seg_s = 0.095_f32;

        for &sr in &[48_000_u32, 44_100_u32] {
            let seg_n = (sr as f32 * seg_s).round() as usize;
            let mut sig = Vec::with_capacity(seg_n * seg_midis.len());
            let mut phase = 0.0_f64;

            for &m in &seg_midis {
                let hz = 440.0_f64 * 2.0_f64.powf(((m - 69.0) / 12.0) as f64);
                for i in 0..seg_n {
                    let env = (i as f32 / 180.0)
                        .min((seg_n - 1 - i) as f32 / 180.0)
                        .min(1.0);
                    phase += 2.0 * std::f64::consts::PI * hz / sr as f64;
                    let sample = 0.7 * phase.sin()
                        + 0.5 * (2.0 * phase).sin()
                        + 0.25 * (3.0 * phase).sin();
                    sig.push(env * (0.28 * sample) as f32);
                }
            }

            let frames = analyze_signal(&sig, sr, PitchTelemetryConfig::default());
            let mut lock_latencies = Vec::with_capacity(seg_midis.len());
            for (seg_idx, &target_midi) in seg_midis.iter().enumerate() {
                let t0 = seg_idx as f64 * seg_s as f64 * 1000.0;
                let t1 = (seg_idx + 1) as f64 * seg_s as f64 * 1000.0;
                let first_hit = frames.iter().find(|f| {
                    f.voiced
                        && f.timestamp_ms >= t0
                        && f.timestamp_ms <= t1
                        && (f.midi_note.unwrap() - target_midi).abs() * 100.0 < 25.0
                });
                let hit = first_hit.unwrap_or_else(|| {
                    panic!(
                        "missed short 95 ms bar {seg_idx} (MIDI {target_midi}) @ {sr} Hz"
                    )
                });
                let win_center_shift_ms = 0.5 * (1536.0 / sr as f64) * 1000.0;
                let lag_ms = (hit.timestamp_ms - win_center_shift_ms - t0).max(0.0);
                lock_latencies.push(lag_ms);
            }
            let avg_lag = lock_latencies.iter().sum::<f64>() / lock_latencies.len() as f64;
            assert!(
                avg_lag < 30.0,
                "expected average lock latency < 30 ms @ {sr} Hz, got {avg_lag:.1} ms"
            );
        }
    }

    #[test]
    fn rapid_alternation_trill_tracks_80ms_notes() {
        let sr = 48_000_u32;
        let seg_midis = [60.0_f32, 64.0, 60.0, 64.0, 67.0, 62.0, 67.0, 62.0, 72.0, 60.0];
        let seg_s = 0.080_f32;
        let seg_n = (sr as f32 * seg_s).round() as usize;
        let mut sig = Vec::with_capacity(seg_n * seg_midis.len());
        let mut phase = 0.0_f64;

        for &m in &seg_midis {
            let hz = 440.0_f64 * 2.0_f64.powf(((m - 69.0) / 12.0) as f64);
            for i in 0..seg_n {
                let env = (i as f32 / 140.0)
                    .min((seg_n - 1 - i) as f32 / 140.0)
                    .min(1.0);
                phase += 2.0 * std::f64::consts::PI * hz / sr as f64;
                let sample = 0.7 * phase.sin()
                    + 0.5 * (2.0 * phase).sin()
                    + 0.25 * (3.0 * phase).sin();
                sig.push(env * (0.28 * sample) as f32);
            }
        }

        let frames = analyze_signal(&sig, sr, PitchTelemetryConfig::default());
        for (seg_idx, &target_midi) in seg_midis.iter().enumerate() {
            let t0 = seg_idx as f64 * seg_s as f64 * 1000.0;
            let t1 = (seg_idx + 1) as f64 * seg_s as f64 * 1000.0;
            let hit = frames.iter().any(|f| {
                f.voiced
                    && f.timestamp_ms >= t0
                    && f.timestamp_ms <= t1 + 16.0
                    && (f.midi_note.unwrap() - target_midi).abs() * 100.0 < 25.0
            });
            assert!(
                hit,
                "missed 80 ms alternating bar {seg_idx} (MIDI {target_midi})"
            );
        }
    }
}
