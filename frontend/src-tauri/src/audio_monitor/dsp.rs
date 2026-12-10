use std::f32::consts::{FRAC_PI_2, PI, SQRT_2};

use super::params::MonitorParams;

#[inline]
fn db_to_lin(db: f32) -> f32 {
    10.0_f32.powf(db * 0.05)
}

#[inline]
fn lin_to_db(lin: f32) -> f32 {
    20.0 * lin.max(1e-6).log10()
}

#[inline]
fn smooth_coeff(tc_sec: f32, sr: f32) -> f32 {
    if tc_sec <= 0.0 {
        1.0
    } else {
        1.0 - (-1.0 / (tc_sec * sr)).exp()
    }
}

/// Prevents x86 subnormal float slowdowns in decaying IIR feedback loops.
#[inline]
fn flush_denormal(x: f32) -> f32 {
    if x.abs() < 1e-20 {
        0.0
    } else {
        x
    }
}

/// Zero-latency soft clipper (1:1 up to 0.85, smoothly saturates toward 0.98).
#[inline]
fn soft_clip(x: f32) -> f32 {
    const KNEE: f32 = 0.85;
    const CEILING: f32 = 0.98;
    const HEADROOM: f32 = CEILING - KNEE;
    let ax = x.abs();
    if ax <= KNEE {
        x
    } else {
        x.signum() * (KNEE + HEADROOM * ((ax - KNEE) / HEADROOM).tanh())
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
    fn bypass() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn reset_state(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    fn set_highpass(&mut self, sr: f32, freq: f32, q: f32) {
        let f = freq.clamp(10.0, sr * 0.45);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha;
        self.b0 = ((1.0 + cos_w) * 0.5) / a0;
        self.b1 = -(1.0 + cos_w) / a0;
        self.b2 = ((1.0 + cos_w) * 0.5) / a0;
        self.a1 = (-2.0 * cos_w) / a0;
        self.a2 = (1.0 - alpha) / a0;
    }

    fn set_lowpass(&mut self, sr: f32, freq: f32, q: f32) {
        let f = freq.clamp(40.0, sr * 0.45);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha;
        self.b0 = ((1.0 - cos_w) * 0.5) / a0;
        self.b1 = (1.0 - cos_w) / a0;
        self.b2 = ((1.0 - cos_w) * 0.5) / a0;
        self.a1 = (-2.0 * cos_w) / a0;
        self.a2 = (1.0 - alpha) / a0;
    }

    fn set_peaking(&mut self, sr: f32, freq: f32, q: f32, gain_db: f32) {
        if gain_db.abs() < 0.05 {
            self.b0 = 1.0;
            self.b1 = 0.0;
            self.b2 = 0.0;
            self.a1 = 0.0;
            self.a2 = 0.0;
            return;
        }
        let f = freq.clamp(20.0, sr * 0.45);
        let a = 10.0_f32.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let alpha = w0.sin() / (2.0 * q.max(0.1));
        let a0 = 1.0 + alpha / a;
        self.b0 = (1.0 + alpha * a) / a0;
        self.b1 = (-2.0 * cos_w) / a0;
        self.b2 = (1.0 - alpha * a) / a0;
        self.a1 = (-2.0 * cos_w) / a0;
        self.a2 = (1.0 - alpha / a) / a0;
    }

    fn set_highshelf(&mut self, sr: f32, freq: f32, gain_db: f32) {
        if gain_db.abs() < 0.05 {
            self.b0 = 1.0;
            self.b1 = 0.0;
            self.b2 = 0.0;
            self.a1 = 0.0;
            self.a2 = 0.0;
            return;
        }
        let f = freq.clamp(100.0, sr * 0.45);
        let a = 10.0_f32.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * f / sr;
        let cos_w = w0.cos();
        let sin_w = w0.sin();
        let alpha = sin_w * 0.5 * SQRT_2;
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
        let a0 = (a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha;
        self.b0 = (a * ((a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha)) / a0;
        self.b1 = (-2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w)) / a0;
        self.b2 = (a * ((a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha)) / a0;
        self.a1 = (2.0 * ((a - 1.0) - (a + 1.0) * cos_w)) / a0;
        self.a2 = ((a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha) / a0;
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = flush_denormal(self.b1 * x - self.a1 * y + self.z2);
        self.z2 = flush_denormal(self.b2 * x - self.a2 * y);
        y
    }
}

/// Zero-lookahead feed-forward soft-knee compressor (0 samples delay).
struct SoftKneeCompressor {
    env_db: f32,
    attack_coeff: f32,
    release_coeff: f32,
}

impl SoftKneeCompressor {
    fn new(sr: f32, attack_sec: f32, release_sec: f32) -> Self {
        Self {
            env_db: -96.0,
            attack_coeff: smooth_coeff(attack_sec, sr),
            release_coeff: smooth_coeff(release_sec, sr),
        }
    }

    #[inline]
    fn process(
        &mut self,
        x: f32,
        threshold_db: f32,
        ratio: f32,
        knee_db: f32,
        makeup_lin: f32,
    ) -> f32 {
        if ratio <= 1.02 {
            return x;
        }
        let level_db = lin_to_db(x.abs());
        let coeff = if level_db > self.env_db {
            self.attack_coeff
        } else {
            self.release_coeff
        };
        self.env_db += coeff * (level_db - self.env_db);

        let over = self.env_db - threshold_db;
        let half_knee = knee_db * 0.5;
        let gain_reduction_db = if over <= -half_knee {
            0.0
        } else if over >= half_knee {
            over * (1.0 - 1.0 / ratio)
        } else {
            let t = over + half_knee;
            (1.0 - 1.0 / ratio) * (t * t) / (2.0 * knee_db)
        };

        if gain_reduction_db <= 0.01 {
            x * makeup_lin
        } else {
            x * db_to_lin(-gain_reduction_db) * makeup_lin
        }
    }
}

struct DelayLine {
    buf: Vec<f32>,
    write_idx: usize,
}

impl DelayLine {
    fn new(max_samples: usize) -> Self {
        Self {
            buf: vec![0.0; max_samples.max(8)],
            write_idx: 0,
        }
    }

    fn clear(&mut self) {
        self.buf.fill(0.0);
        self.write_idx = 0;
    }

    #[inline]
    fn write(&mut self, sample: f32) {
        self.buf[self.write_idx] = flush_denormal(sample);
        self.write_idx += 1;
        if self.write_idx >= self.buf.len() {
            self.write_idx = 0;
        }
    }

    #[inline]
    fn read_linear(&self, delay_samples: f32) -> f32 {
        let len = self.buf.len() as f32;
        let clamped = delay_samples.clamp(1.0, len - 2.0);
        let mut read_pos = self.write_idx as f32 - clamped;
        if read_pos < 0.0 {
            read_pos += len;
        }
        let i0 = read_pos as usize % self.buf.len();
        let i1 = (i0 + 1) % self.buf.len();
        let frac = read_pos - read_pos.floor();
        self.buf[i0] + (self.buf[i1] - self.buf[i0]) * frac
    }
}

struct CombFilter {
    buf: Vec<f32>,
    idx: usize,
    filter_store: f32,
}

impl CombFilter {
    fn new(len: usize) -> Self {
        Self {
            buf: vec![0.0; len.max(8)],
            idx: 0,
            filter_store: 0.0,
        }
    }

    fn clear(&mut self) {
        self.buf.fill(0.0);
        self.idx = 0;
        self.filter_store = 0.0;
    }

    #[inline]
    fn process(&mut self, input: f32, feedback: f32, damp: f32) -> f32 {
        let output = self.buf[self.idx];
        self.filter_store = flush_denormal(output * (1.0 - damp) + self.filter_store * damp);
        self.buf[self.idx] = flush_denormal(input + self.filter_store * feedback);
        self.idx += 1;
        if self.idx >= self.buf.len() {
            self.idx = 0;
        }
        output
    }
}

struct AllpassFilter {
    buf: Vec<f32>,
    idx: usize,
}

impl AllpassFilter {
    fn new(len: usize) -> Self {
        Self {
            buf: vec![0.0; len.max(4)],
            idx: 0,
        }
    }

    fn clear(&mut self) {
        self.buf.fill(0.0);
        self.idx = 0;
    }

    #[inline]
    fn process(&mut self, input: f32) -> f32 {
        let bufout = self.buf[self.idx];
        let output = -input + bufout;
        self.buf[self.idx] = flush_denormal(input + bufout * 0.5);
        self.idx += 1;
        if self.idx >= self.buf.len() {
            self.idx = 0;
        }
        output
    }
}

/// Lush stereo Freeverb-style vocal hall reverb (zero latency on dry path, auto-sleeps when idle).
struct StereoVocalReverb {
    pre_delay: DelayLine,
    hpf: Biquad,
    combs_l: [CombFilter; 4],
    combs_r: [CombFilter; 4],
    allpass_l: [AllpassFilter; 2],
    allpass_r: [AllpassFilter; 2],
    sr: f32,
}

impl StereoVocalReverb {
    fn new(sr: f32) -> Self {
        let scale = sr / 44100.0;
        let s = |n: usize| ((n as f32) * scale).round() as usize;
        let mut hpf = Biquad::bypass();
        hpf.set_highpass(sr, 220.0, 0.707);
        Self {
            pre_delay: DelayLine::new((sr * 0.08) as usize),
            hpf,
            combs_l: [
                CombFilter::new(s(1116)),
                CombFilter::new(s(1188)),
                CombFilter::new(s(1277)),
                CombFilter::new(s(1356)),
            ],
            combs_r: [
                CombFilter::new(s(1116 + 23)),
                CombFilter::new(s(1188 + 23)),
                CombFilter::new(s(1277 + 23)),
                CombFilter::new(s(1356 + 23)),
            ],
            allpass_l: [AllpassFilter::new(s(556)), AllpassFilter::new(s(441))],
            allpass_r: [
                AllpassFilter::new(s(556 + 23)),
                AllpassFilter::new(s(441 + 23)),
            ],
            sr,
        }
    }

    fn clear(&mut self) {
        self.pre_delay.clear();
        self.hpf.reset_state();
        for c in &mut self.combs_l {
            c.clear();
        }
        for c in &mut self.combs_r {
            c.clear();
        }
        for a in &mut self.allpass_l {
            a.clear();
        }
        for a in &mut self.allpass_r {
            a.clear();
        }
    }

    #[inline]
    fn process(&mut self, input: f32, size: u8, tone: u8) -> (f32, f32) {
        let pre_ms = match size {
            0 => 14.0,
            2 => 34.0,
            _ => 24.0,
        };
        let feedback = match size {
            0 => 0.76,
            2 => 0.89,
            _ => 0.84,
        };
        let damp = match tone {
            0 => 0.58,
            2 => 0.22,
            _ => 0.38,
        };

        let hp = self.hpf.process(input);
        self.pre_delay.write(hp);
        let delayed = self.pre_delay.read_linear(pre_ms * 0.001 * self.sr) * 0.35;

        let mut l = 0.0;
        let mut r = 0.0;
        for c in &mut self.combs_l {
            l += c.process(delayed, feedback, damp);
        }
        for c in &mut self.combs_r {
            r += c.process(delayed, feedback, damp);
        }
        for a in &mut self.allpass_l {
            l = a.process(l);
        }
        for a in &mut self.allpass_r {
            r = a.process(r);
        }
        (l * 0.55, r * 0.55)
    }
}

pub struct VocalDspChain {
    sr: f32,

    // Cached EQ filter state so coefficients only recompute on parameter changes
    last_cal_eq: (bool, f32, f32, f32),
    last_bright_db: f32,
    last_deess_db: f32,

    // Block-precomputed scalar targets (eliminates per-sample powf / log10 in hot loop)
    target_trim: f32,
    target_mix: f32,
    target_mon: f32,
    target_pan: f32,
    target_delay_s: f32,
    cal_leveler_makeup_lin: f32,
    gate_open_lin: f32,
    gate_close_lin: f32,
    tel_wet_mix: f32,
    fx_comp_thresh: f32,
    fx_comp_ratio: f32,
    fx_comp_makeup: f32,

    // Pre-FX calibrated EQ + leveler + gate
    cal_hpf: Biquad,
    cal_low_eq: Biquad,
    cal_pres_eq: Biquad,
    cal_air_eq: Biquad,
    cal_leveler: SoftKneeCompressor,

    gate_env_lin: f32,
    gate_gain: f32,
    gate_open: bool,
    gate_hold_samples: u32,
    gate_attack_c: f32,
    gate_release_c: f32,

    // Serial Voice FX
    fx_comp: SoftKneeCompressor,
    high_shelf: Biquad,
    sibilance_dip: Biquad,

    tel_hpf1: Biquad,
    tel_hpf2: Biquad,
    tel_lpf1: Biquad,
    tel_lpf2: Biquad,
    tel_peak: Biquad,

    grit_hpf: Biquad,
    grit_lpf: Biquad,

    // Parallel stereo FX sends
    chorus_hpf: Biquad,
    chorus_line: DelayLine,
    chorus_lpf: Biquad,
    chorus_phase_l: f32,
    chorus_phase_c: f32,
    chorus_phase_r: f32,

    width_hpf: Biquad,
    width_line: DelayLine,
    width_phase: f32,

    echo_line: DelayLine,
    echo_lpf: Biquad,
    echo_fb_state: f32,
    echo_tail_samples: u32,

    reverb: StereoVocalReverb,
    reverb_tail_samples: u32,

    // Smoothed scalar gains (zero zipper noise)
    s_input_trim: f32,
    s_mix_match: f32,
    s_monitor_gain: f32,
    s_pan: f32,
    s_delay_samples: f32,
    param_smooth: f32,
}

impl VocalDspChain {
    pub fn new(sample_rate: u32) -> Self {
        let sr = (sample_rate.max(16_000)) as f32;

        let mut tel_hpf1 = Biquad::bypass();
        let mut tel_hpf2 = Biquad::bypass();
        let mut tel_lpf1 = Biquad::bypass();
        let mut tel_lpf2 = Biquad::bypass();
        let mut tel_peak = Biquad::bypass();
        tel_hpf1.set_highpass(sr, 480.0, 0.85);
        tel_hpf2.set_highpass(sr, 480.0, 0.85);
        tel_lpf1.set_lowpass(sr, 2700.0, 0.85);
        tel_lpf2.set_lowpass(sr, 2700.0, 0.85);
        tel_peak.set_peaking(sr, 1350.0, 1.3, 5.5);

        let mut grit_hpf = Biquad::bypass();
        let mut grit_lpf = Biquad::bypass();
        grit_hpf.set_highpass(sr, 180.0, 0.707);
        grit_lpf.set_lowpass(sr, 3600.0, 0.707);

        let mut chorus_hpf = Biquad::bypass();
        let mut chorus_lpf = Biquad::bypass();
        chorus_hpf.set_highpass(sr, 200.0, 0.707);
        chorus_lpf.set_lowpass(sr, 5200.0, 0.707);

        let mut width_hpf = Biquad::bypass();
        width_hpf.set_highpass(sr, 220.0, 0.707);

        let mut echo_lpf = Biquad::bypass();
        echo_lpf.set_lowpass(sr, 2900.0, 0.707);

        Self {
            sr,
            last_cal_eq: (false, 999.0, 999.0, 999.0),
            last_bright_db: 999.0,
            last_deess_db: 999.0,

            target_trim: db_to_lin(-8.0),
            target_mix: 1.0,
            target_mon: 0.0,
            target_pan: 0.0,
            target_delay_s: sr * 0.26,
            cal_leveler_makeup_lin: 1.0,
            gate_open_lin: db_to_lin(-54.0),
            gate_close_lin: db_to_lin(-58.0),
            tel_wet_mix: 0.0,
            fx_comp_thresh: -12.0,
            fx_comp_ratio: 1.0,
            fx_comp_makeup: 1.0,

            cal_hpf: Biquad::bypass(),
            cal_low_eq: Biquad::bypass(),
            cal_pres_eq: Biquad::bypass(),
            cal_air_eq: Biquad::bypass(),
            cal_leveler: SoftKneeCompressor::new(sr, 0.010, 0.15),

            gate_env_lin: 0.0,
            gate_gain: 1.0,
            gate_open: true,
            gate_hold_samples: 0,
            gate_attack_c: smooth_coeff(0.006, sr),
            gate_release_c: smooth_coeff(0.090, sr),

            fx_comp: SoftKneeCompressor::new(sr, 0.008, 0.13),
            high_shelf: Biquad::bypass(),
            sibilance_dip: Biquad::bypass(),

            tel_hpf1,
            tel_hpf2,
            tel_lpf1,
            tel_lpf2,
            tel_peak,

            grit_hpf,
            grit_lpf,

            chorus_hpf,
            chorus_line: DelayLine::new((sr * 0.07) as usize),
            chorus_lpf,
            chorus_phase_l: 0.0,
            chorus_phase_c: 2.1,
            chorus_phase_r: 4.2,

            width_hpf,
            width_line: DelayLine::new((sr * 0.06) as usize),
            width_phase: 0.0,

            echo_line: DelayLine::new((sr * 1.1) as usize),
            echo_lpf,
            echo_fb_state: 0.0,
            echo_tail_samples: 0,

            reverb: StereoVocalReverb::new(sr),
            reverb_tail_samples: 0,

            s_input_trim: db_to_lin(-8.0),
            s_mix_match: 1.0,
            s_monitor_gain: 0.0,
            s_pan: 0.0,
            s_delay_samples: sr * 0.26,
            param_smooth: smooth_coeff(0.015, sr),
        }
    }

    pub fn gate_is_open(&self) -> bool {
        self.gate_open
    }

    /// Recomputes filter coefficients and linear gain targets once per audio callback block.
    pub fn prepare_block(&mut self, p: &MonitorParams) {
        self.target_trim = db_to_lin(p.input_trim_db.clamp(-24.0, 12.0));
        self.target_mix = db_to_lin(p.mix_match_db.clamp(-6.0, 12.0));
        self.target_mon = if p.monitor_enabled {
            p.monitor_volume.clamp(0.0, 1.5)
        } else {
            0.0
        };
        self.target_pan = if p.fx_master_enabled {
            p.pan.clamp(-0.85, 0.85)
        } else {
            0.0
        };
        self.target_delay_s = (p.delay_ms.clamp(80.0, 850.0) * 0.001) * self.sr;
        self.cal_leveler_makeup_lin = db_to_lin(p.cal_leveler_makeup_db);
        self.gate_open_lin = db_to_lin(p.gate_threshold_db.clamp(-80.0, -10.0));
        self.gate_close_lin = db_to_lin((p.gate_threshold_db - 4.0).clamp(-84.0, -14.0));
        self.tel_wet_mix = if p.fx_master_enabled && p.filter_level > 0.01 {
            p.filter_level.clamp(0.0, 1.0).powf(0.85)
        } else {
            0.0
        };

        if p.fx_master_enabled && p.comp_level > 0.01 {
            if p.cal_leveler_enabled {
                let g = p.comp_level * 0.55;
                self.fx_comp_thresh = -13.0 - g * 14.0;
                self.fx_comp_ratio = 1.5 + g * 3.0;
                self.fx_comp_makeup = 1.0 + g * 0.18;
            } else {
                self.fx_comp_thresh = -10.0 - p.comp_level * 18.0;
                self.fx_comp_ratio = 1.8 + p.comp_level * 5.0;
                self.fx_comp_makeup = 1.0 + p.comp_level * 0.34;
            }
        } else {
            self.fx_comp_ratio = 1.0;
            self.fx_comp_makeup = 1.0;
        }

        if p.fx_master_enabled && p.reverb_level > 0.005 {
            self.reverb_tail_samples = (self.sr * 2.5) as u32;
        }
        if p.fx_master_enabled && p.delay_level > 0.005 {
            self.echo_tail_samples = (self.sr * 2.0) as u32;
        }

        let cal_tuple = (
            p.cal_eq_enabled,
            p.cal_low_eq_db,
            p.cal_presence_eq_db,
            p.cal_air_eq_db,
        );
        if cal_tuple != self.last_cal_eq {
            self.last_cal_eq = cal_tuple;
            if p.cal_eq_enabled {
                self.cal_hpf.set_highpass(self.sr, 70.0, 0.707);
                self.cal_low_eq.set_peaking(self.sr, 220.0, 0.9, p.cal_low_eq_db);
                self.cal_pres_eq
                    .set_peaking(self.sr, 3400.0, 1.0, p.cal_presence_eq_db);
                self.cal_air_eq.set_highshelf(self.sr, 7500.0, p.cal_air_eq_db);
            } else {
                self.cal_hpf = Biquad::bypass();
                self.cal_low_eq = Biquad::bypass();
                self.cal_pres_eq = Biquad::bypass();
                self.cal_air_eq = Biquad::bypass();
            }
        }

        let target_bright = if p.fx_master_enabled {
            p.brightness_shelf_db
        } else {
            0.0
        };
        if (target_bright - self.last_bright_db).abs() > 0.05 {
            self.last_bright_db = target_bright;
            self.high_shelf.set_highshelf(self.sr, 3500.0, target_bright);
        }

        let target_deess = if p.fx_master_enabled {
            p.sibilance_dip_db
        } else {
            0.0
        };
        if (target_deess - self.last_deess_db).abs() > 0.05 {
            self.last_deess_db = target_deess;
            self.sibilance_dip.set_peaking(self.sr, 6600.0, 2.0, target_deess);
        }
    }

    #[inline]
    pub fn process_sample(&mut self, mono_in: f32, p: &MonitorParams) -> (f32, f32) {
        self.s_input_trim += self.param_smooth * (self.target_trim - self.s_input_trim);
        self.s_mix_match += self.param_smooth * (self.target_mix - self.s_mix_match);
        self.s_monitor_gain += self.param_smooth * (self.target_mon - self.s_monitor_gain);
        self.s_pan += self.param_smooth * (self.target_pan - self.s_pan);
        self.s_delay_samples += 0.002 * (self.target_delay_s - self.s_delay_samples);

        // 1. Pre-FX Input Trim + Corrective Mic EQ
        let mut x = mono_in * self.s_input_trim;
        if p.cal_eq_enabled {
            x = self.cal_hpf.process(x);
            x = self.cal_low_eq.process(x);
            x = self.cal_pres_eq.process(x);
            x = self.cal_air_eq.process(x);
        }

        // 2. Zero-lookahead Auto Vocal Leveler
        if p.cal_leveler_enabled {
            x = self.cal_leveler.process(
                x,
                p.cal_leveler_threshold_db,
                p.cal_leveler_ratio,
                14.0,
                self.cal_leveler_makeup_lin,
            );
        }

        // 3. Optional Noise Gate (4 dB hysteresis + 320 ms hold, linear envelope)
        if p.noise_gate_enabled {
            let raw_abs = mono_in.abs();
            let env_c = if raw_abs > self.gate_env_lin { 0.12 } else { 0.004 };
            self.gate_env_lin =
                flush_denormal(self.gate_env_lin + env_c * (raw_abs - self.gate_env_lin));

            if self.gate_env_lin >= self.gate_open_lin {
                self.gate_open = true;
                self.gate_hold_samples = (self.sr * 0.32) as u32;
            } else if self.gate_open && self.gate_env_lin < self.gate_close_lin {
                if self.gate_hold_samples > 0 {
                    self.gate_hold_samples -= 1;
                } else {
                    self.gate_open = false;
                }
            }
            let target_gate = if self.gate_open { 1.0 } else { 0.0 };
            let gc = if self.gate_open {
                self.gate_attack_c
            } else {
                self.gate_release_c
            };
            self.gate_gain = flush_denormal(self.gate_gain + gc * (target_gate - self.gate_gain));
            x *= self.gate_gain;
        } else {
            self.gate_open = true;
            self.gate_gain = 1.0;
        }

        // 4. Voice FX Insert
        let (mut out_l, mut out_r) = if p.fx_master_enabled {
            // 4a. Zero-lookahead Compressor (backs off if pre-leveler is active)
            if self.fx_comp_ratio > 1.02 {
                x = self.fx_comp.process(
                    x,
                    self.fx_comp_thresh,
                    self.fx_comp_ratio,
                    12.0,
                    self.fx_comp_makeup,
                );
            }

            // 4b. Presence / Air + 6.6 kHz Sibilance Dip
            x = self.high_shelf.process(x);
            x = self.sibilance_dip.process(x);

            // 4c. Telephone 24 dB/oct EQ + Crunch
            if self.tel_wet_mix > 0.005 {
                let mut f = self.tel_hpf1.process(x);
                f = self.tel_hpf2.process(f);
                f = self.tel_lpf1.process(f);
                f = self.tel_lpf2.process(f);
                f = self.tel_peak.process(f);
                f = (3.2 * (f * 1.65)).tanh() / (3.2 * 1.65);
                x = x * (1.0 - self.tel_wet_mix) + f * (self.tel_wet_mix * 1.28);
            }

            // 4d. Unity-Gain Warm Grit
            if p.grit_level > 0.01 {
                let g = p.grit_level.clamp(0.0, 1.0);
                let drive = 1.0 + g * 1.45;
                let mix = g * 0.65;
                let mut s = self.grit_hpf.process(x) * drive;
                s = (2.6 * s).tanh() / (2.6 * drive);
                s = self.grit_lpf.process(s);
                x = x * (1.0 - mix) + s * mix;
            }

            // Unity-gain equal-power stereo pan (1.0, 1.0 at center so FX bypass has 0 dB jump)
            let pan_angle = (self.s_pan + 1.0) * 0.5 * FRAC_PI_2;
            let mut l = x * (pan_angle.cos() * SQRT_2);
            let mut r = x * (pan_angle.sin() * SQRT_2);

            // 4e. Parallel Chorus / Harmony (3-voice stereo)
            if p.chorus_level > 0.005 {
                let ch_in = self.chorus_hpf.process(x);
                self.chorus_line.write(ch_in);
                let send = p.chorus_level * 0.74 * 0.46;
                let inv_sr = 2.0 * PI / self.sr;
                self.chorus_phase_l = (self.chorus_phase_l + 0.42 * inv_sr) % (2.0 * PI);
                self.chorus_phase_c = (self.chorus_phase_c + 0.68 * inv_sr) % (2.0 * PI);
                self.chorus_phase_r = (self.chorus_phase_r + 0.94 * inv_sr) % (2.0 * PI);

                let dl = (0.012 + 0.0016 * self.chorus_phase_l.sin()) * self.sr;
                let dc = (0.021 + 0.0019 * self.chorus_phase_c.sin()) * self.sr;
                let dr = (0.029 + 0.0016 * self.chorus_phase_r.sin()) * self.sr;

                let vl = self.chorus_line.read_linear(dl);
                let vc = self.chorus_line.read_linear(dc);
                let vr = self.chorus_line.read_linear(dr);
                let toned_c = self.chorus_lpf.process(vc);
                l += (vl * 0.85 + toned_c * 0.45) * send;
                r += (vr * 0.85 + toned_c * 0.45) * send;
            } else {
                self.chorus_line.write(0.0);
            }

            // 4f. Parallel Doubler / Stereo Width
            if p.width_level > 0.005 {
                let w_in = self.width_hpf.process(x);
                self.width_line.write(w_in);
                let send = p.width_level * 0.62 * 0.52;
                self.width_phase = (self.width_phase + 0.75 * 2.0 * PI / self.sr) % (2.0 * PI);
                let mod_s = 0.0014 * self.width_phase.sin();
                let wl = self.width_line.read_linear((0.017 + mod_s) * self.sr);
                let wr = self.width_line.read_linear((0.028 - mod_s) * self.sr);
                l += wl * send;
                r += wr * send;
            } else {
                self.width_line.write(0.0);
            }

            // 4g. Parallel BPM Echo / Delay (auto-sleeps after tail decays)
            if p.delay_level > 0.005 || self.echo_tail_samples > 0 {
                let echo_send = if p.delay_level > 0.005 {
                    p.delay_level * 0.68
                } else {
                    0.0
                };
                let echo_fb = 0.16 + p.delay_level * 0.28;
                self.echo_line.write(x * echo_send + self.echo_fb_state * echo_fb);
                let echo_raw = self.echo_line.read_linear(self.s_delay_samples);
                self.echo_fb_state = flush_denormal(self.echo_lpf.process(echo_raw));
                let ret = self.echo_fb_state * 0.62;
                l += ret;
                r += ret;

                if p.delay_level <= 0.005 {
                    self.echo_tail_samples = self.echo_tail_samples.saturating_sub(1);
                    if self.echo_tail_samples == 0 {
                        self.echo_line.clear();
                        self.echo_lpf.reset_state();
                        self.echo_fb_state = 0.0;
                    }
                }
            }

            // 4h. Parallel Stereo Reverb (auto-sleeps after tail decays)
            if p.reverb_level > 0.005 || self.reverb_tail_samples > 0 {
                let rev_send = if p.reverb_level > 0.005 {
                    p.reverb_level * 0.72
                } else {
                    0.0
                };
                let (rev_l, rev_r) = self.reverb.process(x * rev_send, p.reverb_size, p.reverb_tone);
                l += rev_l * 0.62;
                r += rev_r * 0.62;

                if p.reverb_level <= 0.005 {
                    self.reverb_tail_samples = self.reverb_tail_samples.saturating_sub(1);
                    if self.reverb_tail_samples == 0 {
                        self.reverb.clear();
                    }
                }
            }

            (l, r)
        } else {
            if self.reverb_tail_samples > 0 {
                self.reverb_tail_samples = 0;
                self.reverb.clear();
            }
            if self.echo_tail_samples > 0 {
                self.echo_tail_samples = 0;
                self.echo_line.clear();
                self.echo_lpf.reset_state();
                self.echo_fb_state = 0.0;
            }
            (x, x)
        };

        // 5. Post-FX Mix-Match Gain + Monitor Volume + Zero-Latency Soft-Clipper
        let final_gain = self.s_mix_match * self.s_monitor_gain;
        out_l = soft_clip(out_l * final_gain);
        out_r = soft_clip(out_r * final_gain);
        (out_l, out_r)
    }
}