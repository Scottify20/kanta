import {
  DestroyRef,
  Injectable,
  NgZone,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { AudioPlayerService } from './audio-player.service';
import { MicMonitorInsertBus, MicPitchService } from './mic-pitch.service';
import { inputChannelModeToNative } from './mic-pitch.util';
import { NativeMicMonitorService, NativeMonitorParams } from './native-mic-monitor.service';
import {
  MidiAlignmentInfo,
  SongManifest,
  SongsService,
  VocalFxSummary,
  VocalProfile,
} from '../api/songs.service';

export type VoiceFxId =
  | 'compression'
  | 'brightness'
  | 'reverb'
  | 'harmony'
  | 'width'
  | 'pan'
  | 'delay'
  | 'grit'
  | 'filter';

export type VoiceFxCategory = 'core' | 'space' | 'creative';
export type VoiceFxPresetId = 'auto' | 'studio' | 'hall' | 'intimate' | 'dry';

export interface VoiceFxPreset {
  id: VoiceFxPresetId;
  label: string;
  tip: string;
}

export interface VoiceFxDefinition {
  id: VoiceFxId;
  label: string;
  category: VoiceFxCategory;
  tip: string;
  autoSupported: boolean;
  defaultEnabled: boolean;
  defaultIntensity: number;
}

export interface VoiceFxLayerState {
  enabled: boolean;
  intensity: number;
}

export interface VoiceFxLayerView extends VoiceFxDefinition {
  enabled: boolean;
  intensity: number;
  detected: boolean;
  songBaseline: number;
  isAutoFollowing: boolean;
}

type ExtendedVocalFxSummary = VocalFxSummary & {
  sample_rate?: number;
  auto_fx?: string[];
};

interface SongFxDetection {
  allowedAuto: Set<string>;
  detected: Record<VoiceFxId, boolean>;
  baseline: Record<VoiceFxId, number>;
}

interface FxAudioGraph {
  context: AudioContext;
  bus: MicMonitorInsertBus;
  compressor: DynamicsCompressorNode;
  compMakeup: GainNode;
  compressorRouted: boolean;
  highShelf: BiquadFilterNode;
  sibilanceDip: BiquadFilterNode;
  filterDry: GainNode;
  filterWet: GainNode;
  filterHpf1: BiquadFilterNode;
  filterHpf2: BiquadFilterNode;
  filterLpf1: BiquadFilterNode;
  filterLpf2: BiquadFilterNode;
  filterPeak: BiquadFilterNode;
  filterPreSat: GainNode;
  filterSat: WaveShaperNode;
  filterPostSat: GainNode;
  filterMerge: GainNode;
  gritDry: GainNode;
  gritWet: GainNode;
  gritHpf: BiquadFilterNode;
  gritPreGain: GainNode;
  gritShaper: WaveShaperNode;
  gritTone: BiquadFilterNode;
  gritPostGain: GainNode;
  gritMerge: GainNode;
  panner: StereoPannerNode;
  stageBus: GainNode;
  dryGain: GainNode;
  chorusSend: GainNode;
  chorusHpf: BiquadFilterNode;
  chorusDelayL: DelayNode;
  chorusDelayC: DelayNode;
  chorusDelayR: DelayNode;
  chorusPanL: StereoPannerNode;
  chorusPanR: StereoPannerNode;
  chorusLfoL: OscillatorNode;
  chorusLfoC: OscillatorNode;
  chorusLfoR: OscillatorNode;
  chorusLfoGainL: GainNode;
  chorusLfoGainC: GainNode;
  chorusLfoGainR: GainNode;
  chorusTone: BiquadFilterNode;
  chorusReturn: GainNode;
  widthSend: GainNode;
  widthHpf: BiquadFilterNode;
  widthDelayL: DelayNode;
  widthDelayR: DelayNode;
  widthPanL: StereoPannerNode;
  widthPanR: StereoPannerNode;
  widthLfo: OscillatorNode;
  widthLfoGainL: GainNode;
  widthLfoGainR: GainNode;
  widthReturn: GainNode;
  delaySend: GainNode;
  delayNode: DelayNode;
  delayFilter: BiquadFilterNode;
  delayFeedback: GainNode;
  delayReturn: GainNode;
  reverbSend: GainNode;
  reverbHpf: BiquadFilterNode;
  reverbPreDelay: DelayNode;
  convolver: ConvolverNode;
  reverbReturn: GainNode;
  reverbIrKey: string;
}

const DEFAULT_AUTO_DSP_FX: readonly VoiceFxId[] = [
  'compression',
  'brightness',
  'reverb',
  'harmony',
  'width',
  'pan',
];

export const VOICE_FX_PRESETS: readonly VoiceFxPreset[] = [
  { id: 'auto', label: 'Song Auto', tip: 'Follows each song’s analyzed vocal effects automatically' },
  { id: 'studio', label: 'Studio', tip: 'Crisp compression, gentle presence, and light room polish' },
  { id: 'hall', label: 'Concert', tip: 'Lush hall reverb, stereo width, and subtle BPM echo' },
  { id: 'intimate', label: 'Warm', tip: 'Close ballad warmth with smooth leveling and soft tail' },
  { id: 'dry', label: 'Dry', tip: 'Bypass all voice effects cleanly' },
];

export const VOICE_FX_DEFINITIONS: readonly VoiceFxDefinition[] = [
  {
    id: 'compression',
    label: 'Compressor',
    category: 'core',
    tip: 'Evens out quiet verses and loud chorus belts for close studio presence.',
    autoSupported: true,
    defaultEnabled: true,
    defaultIntensity: 0.45,
  },
  {
    id: 'brightness',
    label: 'Presence / Air',
    category: 'core',
    tip: 'Adds crisp high-end vocal clarity and air around 3.5 kHz.',
    autoSupported: true,
    defaultEnabled: true,
    defaultIntensity: 0.56,
  },
  {
    id: 'reverb',
    label: 'Reverb',
    category: 'core',
    tip: 'Stereo room/hall ambience automatically sized and toned to match the track.',
    autoSupported: true,
    defaultEnabled: true,
    defaultIntensity: 0.55,
  },
  {
    id: 'harmony',
    label: 'Chorus / Harmony',
    category: 'space',
    tip: 'Lush 3-voice stereo vocal chorus that swells during harmonized backing sections.',
    autoSupported: true,
    defaultEnabled: false,
    defaultIntensity: 0.55,
  },
  {
    id: 'width',
    label: 'Doubler / Width',
    category: 'space',
    tip: 'Stereo micro-detuned vocal doubler for wide chorus hooks.',
    autoSupported: true,
    defaultEnabled: false,
    defaultIntensity: 0.5,
  },
  {
    id: 'pan',
    label: 'Stereo Pan',
    category: 'space',
    tip: 'Follows song vocal panning automation (or subtle stereo drift when enabled manually).',
    autoSupported: true,
    defaultEnabled: false,
    defaultIntensity: 0.55,
  },
  {
    id: 'delay',
    label: 'Echo / Delay',
    category: 'creative',
    tip: 'BPM-synced vocal echo with warm damped repeats.',
    autoSupported: false,
    defaultEnabled: false,
    defaultIntensity: 0.5,
  },
  {
    id: 'grit',
    label: 'Warm Grit',
    category: 'creative',
    tip: 'Unity-gain analog vocal saturation for subtle warmth and rock edge without feedback.',
    autoSupported: false,
    defaultEnabled: false,
    defaultIntensity: 0.45,
  },
  {
    id: 'filter',
    label: 'Telephone EQ',
    category: 'creative',
    tip: 'Steep 24 dB/oct radio & telephone vocal bandpass with warm lo-fi crunch.',
    autoSupported: false,
    defaultEnabled: false,
    defaultIntensity: 0.85,
  },
];

const MASTER_KEY = 'kanta.voiceFx.masterEnabled';
const AUTO_FOLLOW_KEY = 'kanta.voiceFx.autoFollow';
const LAYERS_KEY = 'kanta.voiceFx.layers.v4';
const AUTOMATION_TICK_MS = 60;
const MANUAL_SMOOTH_TC_S = 0.035;
const AUTO_GLIDE_TC_S = 0.55;
const SEEK_JUMP_MS = 650;
const MAX_CACHED_PROFILES = 8;

function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // storage unavailable
  }
}

function defaultLayerStates(): Record<VoiceFxId, VoiceFxLayerState> {
  const map = {} as Record<VoiceFxId, VoiceFxLayerState>;
  for (const def of VOICE_FX_DEFINITIONS) {
    map[def.id] = { enabled: def.defaultEnabled, intensity: def.defaultIntensity };
  }
  return map;
}

function readStoredLayers(): Record<VoiceFxId, VoiceFxLayerState> {
  const defaults = defaultLayerStates();
  const raw = readStorage(LAYERS_KEY);
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw) as Record<string, Partial<VoiceFxLayerState>>;
    if (!parsed || typeof parsed !== 'object') return defaults;
    for (const def of VOICE_FX_DEFINITIONS) {
      const saved = parsed[def.id];
      if (!saved || typeof saved !== 'object') continue;
      defaults[def.id] = {
        enabled: typeof saved.enabled === 'boolean' ? saved.enabled : def.defaultEnabled,
        intensity:
          typeof saved.intensity === 'number' && Number.isFinite(saved.intensity)
            ? Math.max(0, Math.min(1, saved.intensity))
            : def.defaultIntensity,
      };
    }
  } catch {
    return defaults;
  }
  return defaults;
}

function emptyLiveLevels(): Record<VoiceFxId, number> {
  return {
    compression: 0,
    brightness: 0,
    reverb: 0,
    harmony: 0,
    width: 0,
    pan: 0,
    delay: 0,
    grit: 0,
    filter: 0,
  };
}

function emptyDetection(): SongFxDetection {
  return {
    allowedAuto: new Set<string>(DEFAULT_AUTO_DSP_FX),
    detected: {
      compression: false,
      brightness: false,
      reverb: false,
      harmony: false,
      width: false,
      pan: false,
      delay: false,
      grit: false,
      filter: false,
    },
    baseline: emptyLiveLevels(),
  };
}

function percentile(values: number[] | undefined, q: number): number {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

function peakAbs(values: number[] | undefined): number {
  if (!values || values.length === 0) return 0;
  let peak = 0;
  for (let i = 0; i < values.length; i++) {
    const a = Math.abs(values[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

function countAbove(values: number[] | undefined, threshold: number): number {
  if (!values || values.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] >= threshold) count++;
  }
  return count;
}

function sampleSeries(values: number[] | undefined, exactIdx: number, fallback = 0): number {
  if (!values || values.length === 0) return fallback;
  if (exactIdx <= 0) return values[0];
  const last = values.length - 1;
  if (exactIdx >= last) return values[last];
  const lo = Math.floor(exactIdx);
  const hi = Math.min(last, lo + 1);
  const frac = exactIdx - lo;
  return values[lo] + (values[hi] - values[lo]) * frac;
}

function mapMidiSecToStudioMs(midiSec: number, align: MidiAlignmentInfo | null | undefined): number {
  const fromMs = Math.max(0, midiSec) * 1000;
  if (!align) return fromMs;
  const ratio =
    align.tempo_ratio && align.tempo_ratio >= 0.5 && align.tempo_ratio <= 2.0
      ? align.tempo_ratio
      : 1;
  const timeMap = align.time_map;
  if (timeMap && timeMap.length >= 2) {
    if (fromMs <= timeMap[0][0]) {
      return Math.max(0, timeMap[0][1] + (fromMs - timeMap[0][0]) * ratio);
    }
    const last = timeMap[timeMap.length - 1];
    if (fromMs >= last[0]) {
      return Math.max(0, last[1] + (fromMs - last[0]) * ratio);
    }
    const idx = timeMap.findIndex((pt) => pt[0] >= fromMs);
    if (idx > 0) {
      const p0 = timeMap[idx - 1];
      const p1 = timeMap[idx];
      const span = p1[0] - p0[0];
      const frac = span > 0 ? (fromMs - p0[0]) / span : 0;
      return Math.max(0, p0[1] + frac * (p1[1] - p0[1]));
    }
  }
  if (align.reliable || (align.confidence ?? 0) >= 0.45) {
    return Math.max(0, fromMs * ratio + (align.offset_ms || 0));
  }
  return fromMs;
}

function analyzeSongProfileDetection(profile: VocalProfile | null): SongFxDetection {
  if (!profile?.fx_segments) return emptyDetection();
  const seg = profile.fx_segments;
  const sum = profile.fx_summary as ExtendedVocalFxSummary | undefined;

  const allowedAuto = new Set<string>(
    Array.isArray(sum?.auto_fx) && sum.auto_fx.length > 0 ? sum.auto_fx : DEFAULT_AUTO_DSP_FX,
  );

  const compP85 = percentile(seg.compression, 0.85);
  const brightBase =
    typeof sum?.baseline_brightness === 'number'
      ? sum.baseline_brightness
      : percentile(seg.brightness, 0.5) || 0.5;
  const brightP85 = percentile(seg.brightness, 0.85);
  const revP85 = percentile(seg.reverb, 0.85);
  const revMax = peakAbs(seg.reverb);
  const harmP85 = percentile(seg.harmony, 0.85);
  const harmMax = peakAbs(seg.harmony);
  const widthP85 = percentile(seg.width, 0.85);
  const widthMax = peakAbs(seg.width);
  const panMax = peakAbs(seg.pan);

  const delP90 = percentile(seg.delay, 0.9);
  const delMax = peakAbs(seg.delay);
  const gritP85 = percentile(seg.grit, 0.85);
  const gritMax = peakAbs(seg.grit);
  const filtHits = countAbove(seg.filter, 0.45);
  const filtMax = peakAbs(seg.filter);

  return {
    allowedAuto,
    detected: {
      compression: allowedAuto.has('compression') && compP85 >= 0.28,
      brightness:
        allowedAuto.has('brightness') && (Math.abs(brightBase - 0.5) >= 0.08 || brightP85 >= 0.62),
      reverb: allowedAuto.has('reverb') && (revP85 >= 0.2 || revMax >= 0.34),
      harmony: allowedAuto.has('harmony') && (harmP85 >= 0.2 || harmMax >= 0.34),
      width: allowedAuto.has('width') && (widthP85 >= 0.2 || widthMax >= 0.34),
      pan: allowedAuto.has('pan') && (Boolean(sum?.has_pan_automation) || panMax >= 0.2),
      delay:
        allowedAuto.has('delay') && (Boolean(sum?.delay_ms) || delP90 >= 0.16 || delMax >= 0.3),
      grit: allowedAuto.has('grit') && (gritP85 >= 0.22 || gritMax >= 0.36),
      filter: allowedAuto.has('filter') && Boolean(sum?.has_telephone_sections) && filtHits >= 6,
    },
    baseline: {
      compression: compP85,
      brightness: brightBase,
      reverb: revP85,
      harmony: harmP85,
      width: widthP85,
      pan: Math.min(1, panMax),
      delay: Math.max(delP90, sum?.delay_ms ? 0.32 : 0),
      grit: gritP85,
      filter: Math.min(1, filtMax),
    },
  };
}

function makeUnityWarmSaturationCurve(k = 2.6): Float32Array<ArrayBuffer> {
  const samples = 1024;
  const curve = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    curve[i] = Math.tanh(k * x) / k;
  }
  return curve;
}

function buildReverbImpulse(
  context: AudioContext,
  size: 'small' | 'medium' | 'large',
  tone: 'dark' | 'neutral' | 'bright',
): AudioBuffer {
  const sr = context.sampleRate;
  const durationSec = size === 'small' ? 0.8 : size === 'large' ? 2.3 : 1.4;
  const length = Math.max(1, Math.floor(sr * durationSec));
  const buffer = context.createBuffer(2, length, sr);

  const dampAlpha = tone === 'dark' ? 0.16 : tone === 'bright' ? 0.56 : 0.32;
  const decayPower = size === 'small' ? 3.0 : size === 'large' ? 2.2 : 2.55;

  let seed = 0x517cc1b7;
  const nextRand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let lp = 0;
    const attackSamples = Math.min(length, Math.floor(sr * 0.018));
    for (let i = 0; i < length; i++) {
      const white = nextRand();
      lp = lp + dampAlpha * (white - lp);
      const t = i / length;
      const env = Math.pow(1 - t, decayPower);
      const attack = i < attackSamples ? i / attackSamples : 1;
      data[i] = lp * env * attack;
    }
  }
  return buffer;
}

function songIdentityKey(song: Pick<SongManifest, 'artist' | 'album' | 'title'>): string {
  return `${song.artist}\u0000${song.album}\u0000${song.title}`;
}

@Injectable({ providedIn: 'root' })
export class VoiceFxEngineService {
  private readonly micPitch = inject(MicPitchService);
  private readonly nativeMonitor = inject(NativeMicMonitorService);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly songsService = inject(SongsService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly presets = VOICE_FX_PRESETS;
  readonly masterEnabled = signal(readStorage(MASTER_KEY) !== 'false');
  readonly autoFollowSong = signal(readStorage(AUTO_FOLLOW_KEY) !== 'false');
  readonly layerStates = signal<Record<VoiceFxId, VoiceFxLayerState>>(readStoredLayers());
  readonly lastSelectedPreset = signal<VoiceFxPresetId | null>(null);

  private readonly songSwitchOverrides = signal<Partial<Record<VoiceFxId, boolean>>>({});

  readonly songProfile = signal<VocalProfile | null>(null);
  readonly loadingProfile = signal(false);
  readonly liveLevels = signal<Record<VoiceFxId, number>>(emptyLiveLevels());

  private readonly detection = computed(() => analyzeSongProfileDetection(this.songProfile()));

  readonly hasSongProfile = computed(() => this.songProfile() !== null);
  readonly songFxSummary = computed<VocalFxSummary | null>(
    () => this.songProfile()?.fx_summary ?? null,
  );

  readonly bypassedForCalibration = computed(
    () => this.masterEnabled() && this.micPitch.calibrating(),
  );

  readonly activePreset = computed<VoiceFxPresetId | null>(() => {
    if (!this.masterEnabled()) return 'dry';
    if (this.autoFollowSong() && Object.keys(this.songSwitchOverrides()).length === 0) {
      return 'auto';
    }
    return this.lastSelectedPreset();
  });

  readonly effects = computed<VoiceFxLayerView[]>(() => {
    const states = this.layerStates();
    const overrides = this.songSwitchOverrides();
    const det = this.detection();
    const autoFollow = this.autoFollowSong();
    const hasProfile = this.hasSongProfile();

    return VOICE_FX_DEFINITIONS.map((def) => {
      const autoSupported = det.allowedAuto.has(def.id);
      const detected = autoSupported && det.detected[def.id];
      const enabled =
        autoFollow && hasProfile && autoSupported
          ? overrides[def.id] !== undefined
            ? !!overrides[def.id]
            : detected
          : states[def.id].enabled;

      return {
        ...def,
        autoSupported,
        enabled,
        intensity: states[def.id].intensity,
        detected,
        songBaseline: det.baseline[def.id],
        isAutoFollowing: autoFollow && hasProfile && autoSupported && detected && enabled,
      };
    });
  });

  readonly activeEffectCount = computed(() => {
    if (!this.masterEnabled() || this.micPitch.calibrating()) return 0;
    return this.effects().reduce((acc, fx) => acc + (fx.enabled ? 1 : 0), 0);
  });

  readonly detectedEffectCount = computed(() => {
    const det = this.detection().detected;
    return VOICE_FX_DEFINITIONS.reduce((acc, def) => acc + (det[def.id] ? 1 : 0), 0);
  });

  private readonly profileCache = new Map<string, VocalProfile | null>();
  private readonly impulseCache = new Map<string, AudioBuffer>();
  private graph: FxAudioGraph | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private profileFetchSeq = 0;
  private loadedProfileKey: string | null = null;
  private smoothedLevels: Record<VoiceFxId, number> = emptyLiveLevels();
  private smoothedPan = 0;
  private lastProfilePosMs = -1;

  constructor() {
    effect(() => {
      const song = this.songsService.currentSong();
      untracked(() => {
        void this.loadSongProfile(song);
      });
    });

    effect(() => {
      this.micPitch.monitorGraphRevision();
      const micOn = this.micPitch.active();
      const masterOn = this.masterEnabled();
      const isCalibrating = this.micPitch.calibrating();
      const nativeRunning = this.nativeMonitor.running();

      untracked(() => {
        if (nativeRunning) {
          this.detachGraph(micOn, false);
          this.ensureAutomationLoop();
          this.applyCurrentFrame(false);
        } else if (micOn && masterOn && !isCalibrating) {
          this.attachGraph();
        } else {
          this.detachGraph(micOn, true);
        }
      });
    });

    // Reactively push any mic, mute, USB channel, calibration, mix-match, or FX changes immediately.
    effect(() => {
      this.masterEnabled();
      this.autoFollowSong();
      this.layerStates();
      this.songSwitchOverrides();
      this.songProfile();
      this.nativeMonitor.running();
      this.micPitch.calibrating();
      this.micPitch.muted();
      this.micPitch.inputChannelMode();
      this.micPitch.monitorEnabled();
      this.micPitch.monitorVolume();
      this.micPitch.inputTrimDb();
      this.micPitch.appliedMixMatchDb();
      this.micPitch.noiseGateEnabled();
      this.micPitch.gateThresholdDb();
      this.micPitch.calibrationEqEnabled();
      this.micPitch.calibrationLevelerEnabled();
      this.micPitch.lastCalibration();
      untracked(() => {
        this.syncReverbAndDelayConfig();
        this.applyCurrentFrame(false);
      });
    });

    this.destroyRef.onDestroy(() => {
      this.detachGraph(false, true);
    });
  }

  applyPreset(id: VoiceFxPresetId): void {
    if (id === 'dry') {
      this.lastSelectedPreset.set('dry');
      this.setMasterEnabled(false);
      return;
    }

    this.setMasterEnabled(true);
    if (id === 'auto') {
      this.lastSelectedPreset.set('auto');
      this.setAutoFollowSong(true);
      this.songSwitchOverrides.set({});
      return;
    }

    this.setAutoFollowSong(false);
    this.songSwitchOverrides.set({});
    this.lastSelectedPreset.set(id);

    const next = defaultLayerStates();
    for (const def of VOICE_FX_DEFINITIONS) {
      next[def.id] = { enabled: false, intensity: def.defaultIntensity };
    }

    if (id === 'studio') {
      next.compression = { enabled: true, intensity: 0.48 };
      next.brightness = { enabled: true, intensity: 0.58 };
      next.reverb = { enabled: true, intensity: 0.28 };
    } else if (id === 'hall') {
      next.compression = { enabled: true, intensity: 0.55 };
      next.brightness = { enabled: true, intensity: 0.6 };
      next.reverb = { enabled: true, intensity: 0.68 };
      next.width = { enabled: true, intensity: 0.42 };
      next.delay = { enabled: true, intensity: 0.34 };
    } else if (id === 'intimate') {
      next.compression = { enabled: true, intensity: 0.42 };
      next.brightness = { enabled: true, intensity: 0.44 };
      next.reverb = { enabled: true, intensity: 0.36 };
      next.grit = { enabled: true, intensity: 0.22 };
    }

    this.layerStates.set(next);
    writeStorage(LAYERS_KEY, JSON.stringify(next));
  }

  setMasterEnabled(enabled: boolean): void {
    this.masterEnabled.set(enabled);
    writeStorage(MASTER_KEY, String(enabled));
  }

  setAutoFollowSong(enabled: boolean): void {
    this.autoFollowSong.set(enabled);
    writeStorage(AUTO_FOLLOW_KEY, String(enabled));
    if (enabled) {
      this.songSwitchOverrides.set({});
      this.lastSelectedPreset.set('auto');
    } else if (this.lastSelectedPreset() === 'auto') {
      this.lastSelectedPreset.set(null);
    }
  }

  toggleEffect(id: VoiceFxId): void {
    const currentView = this.effects().find((fx) => fx.id === id);
    const nextEnabled = !(currentView?.enabled ?? this.layerStates()[id].enabled);
    this.setEffectEnabled(id, nextEnabled);
  }

  setEffectEnabled(id: VoiceFxId, enabled: boolean): void {
    this.lastSelectedPreset.set(null);
    const currentView = this.effects().find((fx) => fx.id === id);
    if (this.autoFollowSong() && this.hasSongProfile() && currentView?.autoSupported) {
      this.songSwitchOverrides.update((cur) => ({ ...cur, [id]: enabled }));
    } else {
      this.layerStates.update((cur) => {
        const next = { ...cur, [id]: { ...cur[id], enabled } };
        writeStorage(LAYERS_KEY, JSON.stringify(next));
        return next;
      });
    }
  }

  setEffectIntensity(id: VoiceFxId, intensity: number): void {
    this.lastSelectedPreset.set(null);
    const clamped = Number.isFinite(intensity) ? Math.max(0, Math.min(1, intensity)) : 0.5;
    this.layerStates.update((cur) => {
      const next = { ...cur, [id]: { ...cur[id], intensity: clamped } };
      writeStorage(LAYERS_KEY, JSON.stringify(next));
      return next;
    });
  }

  resetDefaults(): void {
    const defaults = defaultLayerStates();
    this.layerStates.set(defaults);
    this.songSwitchOverrides.set({});
    this.lastSelectedPreset.set(this.autoFollowSong() ? 'auto' : null);
    writeStorage(LAYERS_KEY, JSON.stringify(defaults));
  }

  /** Clears cached vocal FX profile data for a song and reloads it if currently active. */
  invalidateSongProfile(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    reloadIfActive = true,
  ): void {
    const key = songIdentityKey(song);
    this.profileCache.delete(key);
    if (this.loadedProfileKey === key) {
      this.loadedProfileKey = null;
      this.lastProfilePosMs = -1;
      if (reloadIfActive) {
        const current = this.songsService.currentSong();
        if (current && songIdentityKey(current) === key) {
          void this.loadSongProfile(current);
        }
      }
    }
  }

  private async loadSongProfile(song: SongManifest | null): Promise<void> {
    if (!song || !song.has_vocal_profile) {
      this.profileFetchSeq++;
      this.loadedProfileKey = null;
      this.lastProfilePosMs = -1;
      this.songSwitchOverrides.set({});
      this.songProfile.set(null);
      this.loadingProfile.set(false);
      return;
    }

    const key = songIdentityKey(song);
    if (key === this.loadedProfileKey && this.songProfile() !== null) {
      return;
    }

    this.lastProfilePosMs = -1;
    this.songSwitchOverrides.set({});

    if (this.profileCache.has(key)) {
      const cached = this.profileCache.get(key) ?? null;
      this.profileCache.delete(key);
      this.profileCache.set(key, cached);
      this.loadedProfileKey = key;
      this.songProfile.set(cached);
      return;
    }

    const seq = ++this.profileFetchSeq;
    this.loadingProfile.set(true);
    try {
      const profile = await firstValueFrom(this.songsService.getSongVocalProfile(song));
      if (seq !== this.profileFetchSeq) return;
      if (this.profileCache.size >= MAX_CACHED_PROFILES) {
        const oldest = this.profileCache.keys().next().value;
        if (oldest) this.profileCache.delete(oldest);
      }
      this.profileCache.set(key, profile);
      this.loadedProfileKey = key;
      this.songProfile.set(profile);
    } catch {
      if (seq === this.profileFetchSeq) {
        this.profileCache.set(key, null);
        this.loadedProfileKey = key;
        this.songProfile.set(null);
      }
    } finally {
      if (seq === this.profileFetchSeq) {
        this.loadingProfile.set(false);
      }
    }
  }

  private attachGraph(): void {
    const bus = this.micPitch.getMonitorInsertBus();
    if (!bus) {
      this.detachGraph(false, true);
      return;
    }

    if (this.graph && this.graph.bus.input === bus.input && this.graph.context === bus.context) {
      this.micPitch.setExternalFxActive(true);
      this.ensureAutomationLoop();
      this.applyCurrentFrame(false);
      return;
    }

    this.detachGraph(false, true);
    const ctx = bus.context;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -16;
    compressor.knee.value = 14;
    compressor.ratio.value = 3;
    compressor.attack.value = 0.01;
    compressor.release.value = 0.14;

    const compMakeup = ctx.createGain();
    compMakeup.gain.value = 1;
    compressor.connect(compMakeup);

    const highShelf = ctx.createBiquadFilter();
    highShelf.type = 'highshelf';
    highShelf.frequency.value = 3500;
    highShelf.gain.value = 0;

    const sibilanceDip = ctx.createBiquadFilter();
    sibilanceDip.type = 'peaking';
    sibilanceDip.frequency.value = 6600;
    sibilanceDip.Q.value = 2.0;
    sibilanceDip.gain.value = 0;

    const filterDry = ctx.createGain();
    filterDry.gain.value = 1;
    const filterWet = ctx.createGain();
    filterWet.gain.value = 0;

    const filterHpf1 = ctx.createBiquadFilter();
    filterHpf1.type = 'highpass';
    filterHpf1.frequency.value = 480;
    filterHpf1.Q.value = 0.85;

    const filterHpf2 = ctx.createBiquadFilter();
    filterHpf2.type = 'highpass';
    filterHpf2.frequency.value = 480;
    filterHpf2.Q.value = 0.85;

    const filterLpf1 = ctx.createBiquadFilter();
    filterLpf1.type = 'lowpass';
    filterLpf1.frequency.value = 2700;
    filterLpf1.Q.value = 0.85;

    const filterLpf2 = ctx.createBiquadFilter();
    filterLpf2.type = 'lowpass';
    filterLpf2.frequency.value = 2700;
    filterLpf2.Q.value = 0.85;

    const filterPeak = ctx.createBiquadFilter();
    filterPeak.type = 'peaking';
    filterPeak.frequency.value = 1350;
    filterPeak.Q.value = 1.3;
    filterPeak.gain.value = 5.5;

    const filterPreSat = ctx.createGain();
    filterPreSat.gain.value = 1.65;
    const filterSat = ctx.createWaveShaper();
    filterSat.curve = makeUnityWarmSaturationCurve(3.2);
    filterSat.oversample = 'none';
    const filterPostSat = ctx.createGain();
    filterPostSat.gain.value = 1 / 1.65;

    const filterMerge = ctx.createGain();
    filterMerge.gain.value = 1;

    const gritDry = ctx.createGain();
    gritDry.gain.value = 1;
    const gritWet = ctx.createGain();
    gritWet.gain.value = 0;
    const gritHpf = ctx.createBiquadFilter();
    gritHpf.type = 'highpass';
    gritHpf.frequency.value = 180;
    const gritPreGain = ctx.createGain();
    gritPreGain.gain.value = 1;
    const gritShaper = ctx.createWaveShaper();
    gritShaper.curve = makeUnityWarmSaturationCurve(2.6);
    gritShaper.oversample = 'none';
    const gritTone = ctx.createBiquadFilter();
    gritTone.type = 'lowpass';
    gritTone.frequency.value = 3600;
    const gritPostGain = ctx.createGain();
    gritPostGain.gain.value = 1;
    const gritMerge = ctx.createGain();
    gritMerge.gain.value = 1;

    const panner = ctx.createStereoPanner();
    panner.pan.value = 0;
    const stageBus = ctx.createGain();
    stageBus.gain.value = 1;

    const dryGain = ctx.createGain();
    dryGain.gain.value = 1;

    const chorusSend = ctx.createGain();
    chorusSend.gain.value = 0;
    const chorusHpf = ctx.createBiquadFilter();
    chorusHpf.type = 'highpass';
    chorusHpf.frequency.value = 200;

    const chorusDelayL = ctx.createDelay(0.08);
    chorusDelayL.delayTime.value = 0.012;
    const chorusDelayC = ctx.createDelay(0.08);
    chorusDelayC.delayTime.value = 0.021;
    const chorusDelayR = ctx.createDelay(0.08);
    chorusDelayR.delayTime.value = 0.029;

    const chorusPanL = ctx.createStereoPanner();
    chorusPanL.pan.value = -0.78;
    const chorusPanR = ctx.createStereoPanner();
    chorusPanR.pan.value = 0.78;

    const chorusLfoL = ctx.createOscillator();
    chorusLfoL.type = 'sine';
    chorusLfoL.frequency.value = 0.42;
    const chorusLfoC = ctx.createOscillator();
    chorusLfoC.type = 'sine';
    chorusLfoC.frequency.value = 0.68;
    const chorusLfoR = ctx.createOscillator();
    chorusLfoR.type = 'sine';
    chorusLfoR.frequency.value = 0.94;

    const chorusLfoGainL = ctx.createGain();
    chorusLfoGainL.gain.value = 0.0016;
    const chorusLfoGainC = ctx.createGain();
    chorusLfoGainC.gain.value = 0.0019;
    const chorusLfoGainR = ctx.createGain();
    chorusLfoGainR.gain.value = 0.0016;

    const chorusTone = ctx.createBiquadFilter();
    chorusTone.type = 'lowpass';
    chorusTone.frequency.value = 5200;
    const chorusReturn = ctx.createGain();
    chorusReturn.gain.value = 0.46;

    chorusLfoL.connect(chorusLfoGainL).connect(chorusDelayL.delayTime);
    chorusLfoC.connect(chorusLfoGainC).connect(chorusDelayC.delayTime);
    chorusLfoR.connect(chorusLfoGainR).connect(chorusDelayR.delayTime);
    chorusLfoL.start();
    chorusLfoC.start();
    chorusLfoR.start();

    const widthSend = ctx.createGain();
    widthSend.gain.value = 0;
    const widthHpf = ctx.createBiquadFilter();
    widthHpf.type = 'highpass';
    widthHpf.frequency.value = 220;
    const widthDelayL = ctx.createDelay(0.08);
    widthDelayL.delayTime.value = 0.017;
    const widthDelayR = ctx.createDelay(0.08);
    widthDelayR.delayTime.value = 0.028;
    const widthPanL = ctx.createStereoPanner();
    widthPanL.pan.value = -0.85;
    const widthPanR = ctx.createStereoPanner();
    widthPanR.pan.value = 0.85;
    const widthLfo = ctx.createOscillator();
    widthLfo.type = 'sine';
    widthLfo.frequency.value = 0.75;
    const widthLfoGainL = ctx.createGain();
    widthLfoGainL.gain.value = 0.0014;
    const widthLfoGainR = ctx.createGain();
    widthLfoGainR.gain.value = -0.0014;
    const widthReturn = ctx.createGain();
    widthReturn.gain.value = 0.52;
    widthLfo.connect(widthLfoGainL).connect(widthDelayL.delayTime);
    widthLfo.connect(widthLfoGainR).connect(widthDelayR.delayTime);
    widthLfo.start();

    const delaySend = ctx.createGain();
    delaySend.gain.value = 0;
    const delayNode = ctx.createDelay(1.2);
    delayNode.delayTime.value = 0.28;
    const delayFilter = ctx.createBiquadFilter();
    delayFilter.type = 'lowpass';
    delayFilter.frequency.value = 2900;
    const delayFeedback = ctx.createGain();
    delayFeedback.gain.value = 0.3;
    const delayReturn = ctx.createGain();
    delayReturn.gain.value = 0.62;

    const reverbSend = ctx.createGain();
    reverbSend.gain.value = 0;
    const reverbHpf = ctx.createBiquadFilter();
    reverbHpf.type = 'highpass';
    reverbHpf.frequency.value = 220;
    const reverbPreDelay = ctx.createDelay(0.12);
    reverbPreDelay.delayTime.value = 0.026;
    const convolver = ctx.createConvolver();
    const reverbReturn = ctx.createGain();
    reverbReturn.gain.value = 0.62;

    bus.input.connect(highShelf);
    highShelf.connect(sibilanceDip);

    sibilanceDip.connect(filterDry).connect(filterMerge);
    sibilanceDip
      .connect(filterHpf1)
      .connect(filterHpf2)
      .connect(filterLpf1)
      .connect(filterLpf2)
      .connect(filterPeak)
      .connect(filterPreSat)
      .connect(filterSat)
      .connect(filterPostSat)
      .connect(filterWet)
      .connect(filterMerge);

    filterMerge.connect(gritDry).connect(gritMerge);
    filterMerge
      .connect(gritHpf)
      .connect(gritPreGain)
      .connect(gritShaper)
      .connect(gritTone)
      .connect(gritPostGain)
      .connect(gritWet)
      .connect(gritMerge);

    gritMerge.connect(panner).connect(stageBus);

    stageBus.connect(dryGain).connect(bus.output);

    stageBus.connect(chorusSend).connect(chorusHpf);
    chorusHpf.connect(chorusDelayL).connect(chorusPanL).connect(chorusTone);
    chorusHpf.connect(chorusDelayC).connect(chorusTone);
    chorusHpf.connect(chorusDelayR).connect(chorusPanR).connect(chorusTone);
    chorusTone.connect(chorusReturn).connect(bus.output);

    stageBus.connect(widthSend).connect(widthHpf);
    widthHpf.connect(widthDelayL).connect(widthPanL).connect(widthReturn);
    widthHpf.connect(widthDelayR).connect(widthPanR).connect(widthReturn);
    widthReturn.connect(bus.output);

    stageBus.connect(delaySend).connect(delayNode).connect(delayFilter);
    delayFilter.connect(delayFeedback).connect(delayNode);
    delayFilter.connect(delayReturn).connect(bus.output);

    stageBus
      .connect(reverbSend)
      .connect(reverbHpf)
      .connect(reverbPreDelay)
      .connect(convolver)
      .connect(reverbReturn);
    reverbReturn.connect(bus.output);

    this.graph = {
      context: ctx,
      bus,
      compressor,
      compMakeup,
      compressorRouted: false,
      highShelf,
      sibilanceDip,
      filterDry,
      filterWet,
      filterHpf1,
      filterHpf2,
      filterLpf1,
      filterLpf2,
      filterPeak,
      filterPreSat,
      filterSat,
      filterPostSat,
      filterMerge,
      gritDry,
      gritWet,
      gritHpf,
      gritPreGain,
      gritShaper,
      gritTone,
      gritPostGain,
      gritMerge,
      panner,
      stageBus,
      dryGain,
      chorusSend,
      chorusHpf,
      chorusDelayL,
      chorusDelayC,
      chorusDelayR,
      chorusPanL,
      chorusPanR,
      chorusLfoL,
      chorusLfoC,
      chorusLfoR,
      chorusLfoGainL,
      chorusLfoGainC,
      chorusLfoGainR,
      chorusTone,
      chorusReturn,
      widthSend,
      widthHpf,
      widthDelayL,
      widthDelayR,
      widthPanL,
      widthPanR,
      widthLfo,
      widthLfoGainL,
      widthLfoGainR,
      widthReturn,
      delaySend,
      delayNode,
      delayFilter,
      delayFeedback,
      delayReturn,
      reverbSend,
      reverbHpf,
      reverbPreDelay,
      convolver,
      reverbReturn,
      reverbIrKey: '',
    };

    this.micPitch.setExternalFxActive(true);
    this.syncReverbAndDelayConfig();
    this.applyCurrentFrame(false);
    this.ensureAutomationLoop();
  }

  private syncCompressorRouting(g: FxAudioGraph, shouldRoute: boolean): void {
    if (g.compressorRouted === shouldRoute) return;
    try {
      g.bus.input.disconnect(g.compressor);
    } catch {
      // ignore
    }
    try {
      g.bus.input.disconnect(g.highShelf);
    } catch {
      // ignore
    }
    try {
      g.compMakeup.disconnect(g.highShelf);
    } catch {
      // ignore
    }

    if (shouldRoute) {
      g.bus.input.connect(g.compressor);
      g.compMakeup.connect(g.highShelf);
    } else {
      g.bus.input.connect(g.highShelf);
    }
    g.compressorRouted = shouldRoute;
  }

  private detachGraph(restoreDryWire: boolean, stopLoop: boolean): void {
    if (stopLoop && this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.graph) {
      const g = this.graph;
      this.graph = null;
      for (const osc of [g.widthLfo, g.chorusLfoL, g.chorusLfoC, g.chorusLfoR]) {
        try {
          osc.stop();
        } catch {
          // ignore
        }
      }
      try {
        g.bus.input.disconnect(g.compressor);
      } catch {
        // ignore
      }
      try {
        g.bus.input.disconnect(g.highShelf);
      } catch {
        // ignore
      }
      const nodes: AudioNode[] = [
        g.compressor,
        g.compMakeup,
        g.highShelf,
        g.sibilanceDip,
        g.filterDry,
        g.filterWet,
        g.filterHpf1,
        g.filterHpf2,
        g.filterLpf1,
        g.filterLpf2,
        g.filterPeak,
        g.filterPreSat,
        g.filterSat,
        g.filterPostSat,
        g.filterMerge,
        g.gritDry,
        g.gritWet,
        g.gritHpf,
        g.gritPreGain,
        g.gritShaper,
        g.gritTone,
        g.gritPostGain,
        g.gritMerge,
        g.panner,
        g.stageBus,
        g.dryGain,
        g.chorusSend,
        g.chorusHpf,
        g.chorusDelayL,
        g.chorusDelayC,
        g.chorusDelayR,
        g.chorusPanL,
        g.chorusPanR,
        g.chorusLfoL,
        g.chorusLfoC,
        g.chorusLfoR,
        g.chorusLfoGainL,
        g.chorusLfoGainC,
        g.chorusLfoGainR,
        g.chorusTone,
        g.chorusReturn,
        g.widthSend,
        g.widthHpf,
        g.widthDelayL,
        g.widthDelayR,
        g.widthPanL,
        g.widthPanR,
        g.widthLfo,
        g.widthLfoGainL,
        g.widthLfoGainR,
        g.widthReturn,
        g.delaySend,
        g.delayNode,
        g.delayFilter,
        g.delayFeedback,
        g.delayReturn,
        g.reverbSend,
        g.reverbHpf,
        g.reverbPreDelay,
        g.convolver,
        g.reverbReturn,
      ];
      for (const node of nodes) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    }
    if (restoreDryWire) {
      this.micPitch.setExternalFxActive(false);
    }
    if (stopLoop) {
      this.smoothedLevels = emptyLiveLevels();
      this.smoothedPan = 0;
      this.lastProfilePosMs = -1;
      this.liveLevels.set(emptyLiveLevels());
    }
  }

  private ensureAutomationLoop(): void {
    if (this.tickTimer !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.tickTimer = setInterval(() => this.applyCurrentFrame(true), AUTOMATION_TICK_MS);
    });
  }

  private computeTargetDelayMs(): number {
    let delayMs = this.songFxSummary()?.delay_ms ?? null;
    if (!delayMs || delayMs < 80 || delayMs > 800) {
      const bpm = this.songsService.currentSong()?.bpm;
      if (typeof bpm === 'number' && bpm >= 55 && bpm <= 210) {
        const eighthMs = 30000 / bpm;
        delayMs = eighthMs < 180 ? eighthMs * 1.5 : eighthMs;
      } else {
        delayMs = 260;
      }
    }
    return Math.max(80, Math.min(850, delayMs));
  }

  private syncReverbAndDelayConfig(): void {
    const g = this.graph;
    if (!g) return;

    const summary = this.songFxSummary();
    const size = summary?.reverb_size ?? 'medium';
    const tone = summary?.reverb_tone ?? 'neutral';
    const irKey = `${g.context.sampleRate}:${size}:${tone}`;
    if (g.reverbIrKey !== irKey) {
      let ir = this.impulseCache.get(irKey);
      if (!ir) {
        ir = buildReverbImpulse(g.context, size, tone);
        this.impulseCache.set(irKey, ir);
      }
      g.convolver.buffer = ir;
      g.reverbIrKey = irKey;
    }

    const targetSec = this.computeTargetDelayMs() / 1000;
    g.delayNode.delayTime.setTargetAtTime(targetSec, g.context.currentTime, 0.06);
  }

  private getProfilePositionMs(): number {
    const liveSec = this.audioPlayer.getLiveCurrentTime();
    if (this.audioPlayer.playbackMode() === 'midi') {
      return mapMidiSecToStudioMs(liveSec, this.songsService.currentSong()?.midi_alignment);
    }
    return Math.max(0, liveSec) * 1000;
  }

  private applyCurrentFrame(isAutoTick: boolean): void {
    const g = this.graph;
    const nativeRunning = this.nativeMonitor.running();
    if (!g && !nativeRunning) return;

    const calibrating = this.micPitch.calibrating();
    const fxActive = this.masterEnabled() && !calibrating;
    const viewMap = new Map<VoiceFxId, VoiceFxLayerView>(
      this.effects().map((fx) => [fx.id, fx]),
    );
    const profile = this.songProfile();
    const det = this.detection();
    const autoFollow = this.autoFollowSong();
    const playing = this.audioPlayer.isPlaying();

    const seg = profile?.fx_segments;
    const hopMs = seg?.hop_ms || 200;
    const posMs = playing ? this.getProfilePositionMs() : -1;
    const isSeekJump =
      isAutoTick &&
      playing &&
      this.lastProfilePosMs >= 0 &&
      Math.abs(posMs - this.lastProfilePosMs) > SEEK_JUMP_MS;
    this.lastProfilePosMs = posMs;

    const exactIdx = playing && posMs >= 0 ? posMs / hopMs : -1;
    const glideAlpha = 1 - Math.exp(-(AUTOMATION_TICK_MS / 1000) / AUTO_GLIDE_TC_S);

    const resolveLevel = (id: VoiceFxId, series?: number[], gainBoost = 1.75): number => {
      if (!fxActive) return 0;
      const fx = viewMap.get(id)!;
      if (!fx.enabled) return 0;

      if (!autoFollow || !seg || !fx.autoSupported || !det.detected[id]) {
        return fx.intensity;
      }

      const rawSongVal =
        playing && exactIdx >= 0
          ? sampleSeries(series, exactIdx, det.baseline[id])
          : det.baseline[id];
      return Math.max(0, Math.min(1, rawSongVal * (fx.intensity * gainBoost)));
    };

    const smoothStep = (
      id: VoiceFxId,
      target: number,
    ): { value: number; tc: number } => {
      const fx = viewMap.get(id)!;
      const useGlide = isAutoTick && !isSeekJump && playing && fx.isAutoFollowing && fxActive;
      if (useGlide) {
        this.smoothedLevels[id] += (target - this.smoothedLevels[id]) * glideAlpha;
        return { value: this.smoothedLevels[id], tc: AUTO_GLIDE_TC_S };
      }
      this.smoothedLevels[id] = target;
      return { value: target, tc: MANUAL_SMOOTH_TC_S };
    };

    const compFx = viewMap.get('compression')!;
    const comp = smoothStep('compression', resolveLevel('compression', seg?.compression));

    const brightFx = viewMap.get('brightness')!;
    const brightTarget =
      fxActive && brightFx.enabled
        ? autoFollow && seg && brightFx.autoSupported && det.detected.brightness
          ? Math.max(
              0,
              Math.min(
                1,
                (playing && exactIdx >= 0
                  ? sampleSeries(seg.brightness, exactIdx, det.baseline.brightness)
                  : det.baseline.brightness) *
                  (0.45 + brightFx.intensity),
              ),
            )
          : brightFx.intensity
        : 0;
    const bright = smoothStep('brightness', brightTarget);

    const rev = smoothStep('reverb', resolveLevel('reverb', seg?.reverb));
    const harm = smoothStep('harmony', resolveLevel('harmony', seg?.harmony));
    const width = smoothStep('width', resolveLevel('width', seg?.width));
    const del = smoothStep('delay', resolveLevel('delay', seg?.delay));
    const grit = smoothStep('grit', resolveLevel('grit', seg?.grit));
    const filt = smoothStep('filter', resolveLevel('filter', seg?.filter, 2.0));

    const panFx = viewMap.get('pan')!;
    const panUseGlide = isAutoTick && !isSeekJump && playing && panFx.isAutoFollowing && fxActive;
    let panTarget = 0;
    if (fxActive && panFx.enabled) {
      if (
        autoFollow &&
        panFx.autoSupported &&
        seg?.pan?.length &&
        det.detected.pan &&
        playing &&
        exactIdx >= 0
      ) {
        const rawPan = sampleSeries(seg.pan, exactIdx, 0);
        panTarget = Math.max(-0.85, Math.min(0.85, rawPan * (panFx.intensity * 1.6)));
      } else {
        panTarget = Math.sin(performance.now() * 0.0014) * 0.45 * panFx.intensity;
      }
    }
    if (panUseGlide) {
      this.smoothedPan += (panTarget - this.smoothedPan) * glideAlpha;
    } else {
      this.smoothedPan = panTarget;
    }
    const panTc = panUseGlide ? AUTO_GLIDE_TC_S : MANUAL_SMOOTH_TC_S;
    this.smoothedLevels.pan =
      fxActive && panFx.enabled ? Math.min(1, Math.abs(this.smoothedPan) / 0.75) : 0;

    // Shared Presence / Air ceiling & 6.6 kHz Sibilance dip calculation
    const cal = this.micPitch.lastCalibration();
    const calEqActive = !calibrating && Boolean(cal && this.micPitch.calibrationEqEnabled());
    const calLevelerActive =
      !calibrating && Boolean(cal && this.micPitch.calibrationLevelerEnabled());
    const calTrebleDb =
      calEqActive && cal
        ? Math.max(0, cal.presenceEqDb) + Math.max(0, cal.airEqDb)
        : 0;
    const rawShelfDb = fxActive && brightFx.enabled ? (bright.value - 0.5) * 10 : 0;
    const cappedShelfDb =
      rawShelfDb > 0
        ? Math.min(rawShelfDb, Math.max(0.5, 5.5 - calTrebleDb * 0.65))
        : rawShelfDb;
    const totalTrebleBoost = Math.max(0, cappedShelfDb) + calTrebleDb;
    const deEssDb =
      fxActive && (totalTrebleBoost > 1.2 || comp.value > 0.35)
        ? -Math.min(3.5, Math.max(0, (totalTrebleBoost - 1.2) * 0.45 + comp.value * 1.15))
        : 0;

    // Path A: Stream complete zero-lookahead snapshot to native Rust WASAPI DSP
    if (nativeRunning) {
      const summary = this.songFxSummary();
      const revSize = summary?.reverb_size === 'small' ? 0 : summary?.reverb_size === 'large' ? 2 : 1;
      const revTone = summary?.reverb_tone === 'dark' ? 0 : summary?.reverb_tone === 'bright' ? 2 : 1;

      const nativeParams: NativeMonitorParams = {
        monitorEnabled: this.micPitch.monitorEnabled() && !this.micPitch.muted(),
        monitorVolume: this.micPitch.monitorVolume(),
        inputTrimDb: this.micPitch.inputTrimDb(),
        mixMatchDb: this.micPitch.appliedMixMatchDb(),
        inputChannelMode: inputChannelModeToNative(this.micPitch.inputChannelMode()),

        calEqEnabled: calEqActive,
        calLowEqDb: cal?.lowEqDb ?? 0,
        calPresenceEqDb: cal?.presenceEqDb ?? 0,
        calAirEqDb: cal?.airEqDb ?? 0,
        calLevelerEnabled: calLevelerActive,
        calLevelerThresholdDb: cal?.levelerThresholdDb ?? -17,
        calLevelerRatio: cal?.levelerRatio ?? 1.8,
        calLevelerMakeupDb: cal?.levelerMakeupDb ?? 0.4,

        noiseGateEnabled: !calibrating && this.micPitch.noiseGateEnabled(),
        gateThresholdDb: this.micPitch.gateThresholdDb(),

        fxMasterEnabled: fxActive,
        compLevel: compFx.enabled ? comp.value : 0,
        brightnessShelfDb: cappedShelfDb,
        sibilanceDipDb: deEssDb,
        filterLevel: filt.value,
        gritLevel: grit.value,
        pan: this.smoothedPan,
        chorusLevel: harm.value,
        widthLevel: width.value,
        delayLevel: del.value,
        delayMs: this.computeTargetDelayMs(),
        reverbLevel: rev.value,
        reverbSize: revSize,
        reverbTone: revTone,
      };
      this.nativeMonitor.pushParams(nativeParams);
    }

    // Path B: Web Audio fallback graph (browser mode or native monitor disabled)
    if (g && fxActive) {
      const now = g.context.currentTime;
      this.syncCompressorRouting(g, compFx.enabled);

      if (!compFx.enabled || comp.value <= 0.01) {
        g.compressor.threshold.setTargetAtTime(0, now, comp.tc);
        g.compressor.ratio.setTargetAtTime(1, now, comp.tc);
        g.compMakeup.gain.setTargetAtTime(1, now, comp.tc);
      } else if (calLevelerActive) {
        const gentle = comp.value * 0.55;
        g.compressor.threshold.setTargetAtTime(-13 - gentle * 14, now, comp.tc);
        g.compressor.ratio.setTargetAtTime(1.5 + gentle * 3.0, now, comp.tc);
        g.compMakeup.gain.setTargetAtTime(1 + gentle * 0.18, now, comp.tc);
      } else {
        g.compressor.threshold.setTargetAtTime(-10 - comp.value * 18, now, comp.tc);
        g.compressor.ratio.setTargetAtTime(1.8 + comp.value * 5.0, now, comp.tc);
        g.compMakeup.gain.setTargetAtTime(1 + comp.value * 0.34, now, comp.tc);
      }

      g.highShelf.gain.setTargetAtTime(cappedShelfDb, now, bright.tc);
      g.sibilanceDip.gain.setTargetAtTime(deEssDb, now, bright.tc);

      const telWet = Math.pow(filt.value, 0.85);
      g.filterDry.gain.setTargetAtTime(Math.max(0, 1 - telWet), now, filt.tc);
      g.filterWet.gain.setTargetAtTime(telWet * 1.28, now, filt.tc);

      const gritDrive = 1 + grit.value * 1.45;
      const gritMix = grit.value * 0.65;
      g.gritPreGain.gain.setTargetAtTime(gritDrive, now, grit.tc);
      g.gritPostGain.gain.setTargetAtTime(1 / gritDrive, now, grit.tc);
      g.gritDry.gain.setTargetAtTime(1 - gritMix, now, grit.tc);
      g.gritWet.gain.setTargetAtTime(gritMix, now, grit.tc);

      g.panner.pan.setTargetAtTime(this.smoothedPan, now, panTc);

      g.chorusSend.gain.setTargetAtTime(harm.value * 0.74, now, harm.tc);
      g.widthSend.gain.setTargetAtTime(width.value * 0.62, now, width.tc);
      g.delaySend.gain.setTargetAtTime(del.value * 0.68, now, del.tc);
      g.delayFeedback.gain.setTargetAtTime(0.16 + del.value * 0.28, now, del.tc);
      g.reverbSend.gain.setTargetAtTime(rev.value * 0.72, now, rev.tc);
    }

    const prev = this.liveLevels();
    const changed =
      !isAutoTick ||
      VOICE_FX_DEFINITIONS.some(
        (def) => Math.abs((prev[def.id] ?? 0) - this.smoothedLevels[def.id]) >= 0.008,
      );
    if (changed) {
      if (isAutoTick) {
        this.ngZone.run(() => this.liveLevels.set({ ...this.smoothedLevels }));
      } else {
        this.liveLevels.set({ ...this.smoothedLevels });
      }
    }
  }
}