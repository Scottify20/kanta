import { DestroyRef, Injectable, NgZone, computed, inject, signal } from '@angular/core';
import { Subject } from 'rxjs';

export interface NativeAudioDeviceInfo {
  id: string;
  label: string;
  isDefault: boolean;
}

export interface NativeAudioDeviceList {
  inputs: NativeAudioDeviceInfo[];
  outputs: NativeAudioDeviceInfo[];
}

export interface NativeMonitorStatus {
  supported: boolean;
  running: boolean;
  inputLabel: string;
  outputLabel: string;
  sampleRate: number;
  capturePeriodFrames: number;
  renderPeriodFrames: number;
  estimatedRoundtripMs: number;
  lowLatencyShared: boolean;
  exclusiveCapture?: boolean;
  inputChannels?: number;
  underruns?: number;
  overruns?: number;
  peakLevel?: number;
  driftPpm?: number;
  gateOpen?: boolean;
  error: string | null;
}

export interface NativeMonitorParams {
  monitorEnabled: boolean;
  monitorVolume: number;
  inputTrimDb: number;
  mixMatchDb: number;
  /** 0 = Sum all channels, 1 = Ch 1 (Left), 2 = Ch 2 (Right) */
  inputChannelMode: number;

  calEqEnabled: boolean;
  calLowEqDb: number;
  calPresenceEqDb: number;
  calAirEqDb: number;
  calLevelerEnabled: boolean;
  calLevelerThresholdDb: number;
  calLevelerRatio: number;
  calLevelerMakeupDb: number;

  noiseGateEnabled: boolean;
  gateThresholdDb: number;

  fxMasterEnabled: boolean;
  compLevel: number;
  brightnessShelfDb: number;
  sibilanceDipDb: number;
  filterLevel: number;
  gritLevel: number;
  pan: number;
  chorusLevel: number;
  widthLevel: number;
  delayLevel: number;
  delayMs: number;
  reverbLevel: number;
  reverbSize: number;
  reverbTone: number;
}

export interface NativePitchTelemetryFrame {
  seq: number;
  timestampMs: number;
  captureLatencyMs: number;
  f0Hz: number;
  midiNote: number | null;
  clarity: number;
  rmsDb: number;
  peak: number;
  hnrDb: number;
  vocalBandRatio: number;
  voiced: boolean;
}

export interface NativePitchTelemetryConfig {
  enabled: boolean;
  minMidi: number | null;
  maxMidi: number | null;
}

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

const PREFER_NATIVE_KEY = 'kanta.mic.nativeMonitorEnabled';
const EXCLUSIVE_CAPTURE_KEY = 'kanta.mic.exclusiveCapture';

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === undefined) return fallback;
    return raw !== 'false';
  } catch {
    return fallback;
  }
}

function writeBoolPref(key: string, enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(key, String(enabled));
  } catch {
    // storage unavailable
  }
}

function getTauriInternals(): TauriInternals | null {
  if (typeof globalThis === 'undefined') return null;
  const raw = (globalThis as unknown as { __TAURI_INTERNALS__?: TauriInternals })
    .__TAURI_INTERNALS__;
  return raw && typeof raw.invoke === 'function' ? raw : null;
}

function readPreferNative(): boolean {
  try {
    return globalThis.localStorage?.getItem(PREFER_NATIVE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function writePreferNative(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(PREFER_NATIVE_KEY, String(enabled));
  } catch {
    // storage unavailable
  }
}

export function defaultNativeMonitorParams(): NativeMonitorParams {
  return {
    monitorEnabled: false,
    monitorVolume: 1.0,
    inputTrimDb: -8.0,
    mixMatchDb: 0.0,
    inputChannelMode: 0,

    calEqEnabled: false,
    calLowEqDb: 0.0,
    calPresenceEqDb: 0.0,
    calAirEqDb: 0.0,
    calLevelerEnabled: false,
    calLevelerThresholdDb: -17.0,
    calLevelerRatio: 1.8,
    calLevelerMakeupDb: 0.4,

    noiseGateEnabled: false,
    gateThresholdDb: -54.0,

    fxMasterEnabled: true,
    compLevel: 0.0,
    brightnessShelfDb: 0.0,
    sibilanceDipDb: 0.0,
    filterLevel: 0.0,
    gritLevel: 0.0,
    pan: 0.0,
    chorusLevel: 0.0,
    widthLevel: 0.0,
    delayLevel: 0.0,
    delayMs: 260.0,
    reverbLevel: 0.0,
    reverbSize: 1,
    reverbTone: 1,
  };
}

@Injectable({ providedIn: 'root' })
export class NativeMicMonitorService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly ngZone = inject(NgZone);

  readonly isTauriRuntime = getTauriInternals() !== null;
  readonly supported = signal(false);
  readonly preferNative = signal(readPreferNative());
  readonly exclusiveCapture = signal(readBoolPref(EXCLUSIVE_CAPTURE_KEY, false));
  readonly running = signal(false);
  readonly status = signal<NativeMonitorStatus | null>(null);
  readonly error = signal('');
  readonly pitchTelemetryActive = signal(false);

  /** Emits whenever the native Rust WASAPI stream drops unexpectedly (e.g. USB mic/speaker unplugged). */
  readonly disconnected = new Subject<NativeMonitorStatus>();

  readonly canUseNative = computed(() => this.supported() && this.preferNative());

  readonly inputChannels = computed(() => this.status()?.inputChannels ?? 0);

  readonly latencyBadgeText = computed(() => {
    const st = this.status();
    if (!this.running() || !st) return '';
    const ms = st.estimatedRoundtripMs > 0 ? `${st.estimatedRoundtripMs.toFixed(1)} ms` : 'Live';
    if (st.exclusiveCapture) return `WASAPI Exclusive ${ms}`;
    return st.lowLatencyShared ? `WASAPI ${ms}` : `Native ${ms}`;
  });

  readonly healthSummary = computed(() => {
    const st = this.status();
    if (!this.running() || !st) return '';
    const xruns = (st.underruns ?? 0) + (st.overruns ?? 0);
    const drift = st.driftPpm ?? 0;
    const parts: string[] = [];
    if (st.sampleRate) parts.push(`${(st.sampleRate / 1000).toFixed(1)} kHz`);
    if (st.inputChannels && st.inputChannels > 1) parts.push(`${st.inputChannels} ch`);
    if (Math.abs(drift) >= 15) parts.push(`${drift > 0 ? '+' : ''}${drift} ppm`);
    if (xruns > 0) parts.push(`${xruns} xruns`);
    return parts.join(' · ');
  });

  private lastParams: NativeMonitorParams = defaultNativeMonitorParams();
  private paramsInFlight = false;
  private queuedParams: NativeMonitorParams | null = null;
  private startSeq = 0;
  private unlistenStatus: (() => void) | null = null;

  private readonly pitchFrameListeners = new Set<(frame: NativePitchTelemetryFrame) => void>();
  private pitchTelemetryEnabled = false;
  private pitchTelemetryConfig: NativePitchTelemetryConfig = {
    enabled: false,
    minMidi: null,
    maxMidi: null,
  };
  private pitchPollTimer: ReturnType<typeof setInterval> | null = null;
  private pitchDrainInFlight = false;
  private pitchTelemetrySeq = 0;

  private readonly onBeforeUnload = (): void => {
    const tauri = getTauriInternals();
    if (tauri && this.running()) {
      void tauri.invoke('mic_monitor_stop').catch(() => undefined);
    }
  };

  constructor() {
    if (this.isTauriRuntime) {
      void this.probeSupport();
      void this.installDisconnectListener();
      if (typeof window !== 'undefined') {
        window.addEventListener('beforeunload', this.onBeforeUnload);
      }
    }
    this.destroyRef.onDestroy(() => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeunload', this.onBeforeUnload);
      }
      this.unlistenStatus?.();
      this.unlistenStatus = null;
      this.pitchFrameListeners.clear();
      this.pitchTelemetryEnabled = false;
      this.stopPitchPollLoop();
      this.pitchTelemetryActive.set(false);
      void this.stop();
    });
  }

  /** Subscribes to native ~50 Hz pitch + HNR telemetry frames outside Angular's zone. */
  onPitchFrame(listener: (frame: NativePitchTelemetryFrame) => void): () => void {
    this.pitchFrameListeners.add(listener);
    return () => {
      this.pitchFrameListeners.delete(listener);
    };
  }

  /** Enables/disables native pitch telemetry streaming and updates singer range priors without restarting WASAPI. */
  async setPitchTelemetry(
    enabled: boolean,
    minMidi: number | null,
    maxMidi: number | null,
  ): Promise<boolean> {
    const seq = ++this.pitchTelemetrySeq;
    const normMin = typeof minMidi === 'number' && Number.isFinite(minMidi) ? minMidi : null;
    const normMax = typeof maxMidi === 'number' && Number.isFinite(maxMidi) ? maxMidi : null;
    const nextConfig: NativePitchTelemetryConfig = {
      enabled,
      minMidi: enabled ? normMin : null,
      maxMidi: enabled ? normMax : null,
    };
    this.pitchTelemetryEnabled = enabled;
    this.pitchTelemetryConfig = nextConfig;

    const tauri = getTauriInternals();
    if (!tauri || !this.supported()) {
      this.stopPitchPollLoop();
      this.pitchTelemetryActive.set(false);
      return false;
    }

    try {
      await tauri.invoke('mic_monitor_set_pitch_telemetry', { config: nextConfig });
      if (seq !== this.pitchTelemetrySeq) return this.pitchTelemetryActive();

      if (!enabled) {
        this.stopPitchPollLoop();
        this.pitchTelemetryActive.set(false);
        return false;
      }

      const active = this.running();
      this.pitchTelemetryActive.set(active);
      if (active) {
        this.ensurePitchPollLoop();
      } else {
        this.stopPitchPollLoop();
      }
      return active;
    } catch {
      if (seq === this.pitchTelemetrySeq) {
        this.stopPitchPollLoop();
        this.pitchTelemetryActive.set(false);
      }
      return false;
    }
  }

  private ensurePitchPollLoop(): void {
    if (this.pitchPollTimer !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.pitchPollTimer = setInterval(() => {
        if (
          this.pitchDrainInFlight ||
          !this.pitchTelemetryEnabled ||
          !this.running() ||
          this.pitchFrameListeners.size === 0
        ) {
          return;
        }
        const tauri = getTauriInternals();
        if (!tauri) return;
        this.pitchDrainInFlight = true;
        void tauri
          .invoke<NativePitchTelemetryFrame[]>('mic_monitor_drain_pitch_frames')
          .then((frames) => {
            if (
              !this.pitchTelemetryEnabled ||
              !this.running() ||
              !Array.isArray(frames) ||
              frames.length === 0
            ) {
              return;
            }
            for (let i = 0; i < frames.length; i++) {
              const frame = frames[i];
              if (!frame) continue;
              for (const listener of this.pitchFrameListeners) {
                listener(frame);
              }
            }
          })
          .catch(() => undefined)
          .finally(() => {
            this.pitchDrainInFlight = false;
          });
      }, 32);
    });
  }

  private stopPitchPollLoop(): void {
    if (this.pitchPollTimer !== null) {
      clearInterval(this.pitchPollTimer);
      this.pitchPollTimer = null;
    }
    this.pitchDrainInFlight = false;
  }

  setPreferNative(enabled: boolean): void {
    this.preferNative.set(enabled);
    writePreferNative(enabled);
    if (!enabled && this.running()) {
      void this.stop();
    }
  }

  setExclusiveCapture(enabled: boolean): void {
    this.exclusiveCapture.set(enabled);
    writeBoolPref(EXCLUSIVE_CAPTURE_KEY, enabled);
  }

  async probeSupport(): Promise<boolean> {
    const tauri = getTauriInternals();
    if (!tauri) {
      this.supported.set(false);
      return false;
    }
    try {
      const st = await tauri.invoke<NativeMonitorStatus>('mic_monitor_status');
      this.status.set(st);
      this.supported.set(Boolean(st?.supported));
      this.running.set(Boolean(st?.running));
      return Boolean(st?.supported);
    } catch {
      this.supported.set(false);
      return false;
    }
  }

  async refreshStatus(): Promise<NativeMonitorStatus | null> {
    const tauri = getTauriInternals();
    if (!tauri || !this.supported()) return null;
    try {
      const st = await tauri.invoke<NativeMonitorStatus>('mic_monitor_status');
      this.status.set(st);
      this.running.set(Boolean(st?.running));
      return st;
    } catch {
      return null;
    }
  }

  async listDevices(): Promise<NativeAudioDeviceList> {
    const tauri = getTauriInternals();
    if (!tauri || !this.supported()) return { inputs: [], outputs: [] };
    try {
      return await tauri.invoke<NativeAudioDeviceList>('mic_monitor_list_devices');
    } catch {
      return { inputs: [], outputs: [] };
    }
  }

  async start(
    inputHint: string | null,
    outputHint: string | null,
    captureMode: string = 'os-voice',
    initialParams?: Partial<NativeMonitorParams>,
  ): Promise<boolean> {
    const tauri = getTauriInternals();
    if (!tauri || !this.canUseNative()) return false;

    const seq = ++this.startSeq;
    this.error.set('');
    const merged: NativeMonitorParams = {
      ...this.lastParams,
      ...(initialParams ?? {}),
    };
    this.lastParams = merged;

    try {
      const st = await tauri.invoke<NativeMonitorStatus>('mic_monitor_start', {
        inputHint: inputHint?.trim() || null,
        outputHint: outputHint?.trim() || null,
        captureMode,
        exclusiveCapture: this.exclusiveCapture(),
        params: merged,
      });
      if (seq !== this.startSeq) {
        if (st.running) {
          void tauri.invoke('mic_monitor_stop').catch(() => undefined);
        }
        return false;
      }
      this.status.set(st);
      this.running.set(Boolean(st.running));
      if (st.running && this.pitchTelemetryEnabled) {
        this.pitchTelemetryActive.set(true);
        void this.setPitchTelemetry(
          true,
          this.pitchTelemetryConfig.minMidi,
          this.pitchTelemetryConfig.maxMidi,
        );
      } else if (!st.running) {
        this.stopPitchPollLoop();
        this.pitchTelemetryActive.set(false);
      }
      return Boolean(st.running);
    } catch (err) {
      if (seq !== this.startSeq) return false;
      const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
      this.error.set(msg || 'Could not start native low-latency monitor.');
      this.running.set(false);
      return false;
    }
  }

  async stop(): Promise<void> {
    this.startSeq++;
    this.queuedParams = null;
    this.stopPitchPollLoop();
    const tauri = getTauriInternals();
    const wasRunning = this.running();
    this.running.set(false);
    this.pitchTelemetryActive.set(false);
    if (!tauri || !wasRunning) return;
    try {
      const st = await tauri.invoke<NativeMonitorStatus>('mic_monitor_stop');
      this.status.set(st);
    } catch {
      // ignore teardown errors
    }
  }

  /** Coalesced parameter push (safe to call at 60 Hz without backlogging Tauri IPC). */
  pushParams(params: NativeMonitorParams): void {
    this.lastParams = params;
    if (!this.running()) return;
    if (this.paramsInFlight) {
      this.queuedParams = params;
      return;
    }
    void this.flushParams(params);
  }

  /** Immediately silences the Rust monitor output (used by Mute & Acoustic Feedback Guard). */
  hardMuteImmediate(): void {
    const muted: NativeMonitorParams = {
      ...this.lastParams,
      monitorEnabled: false,
      monitorVolume: 0,
    };
    this.lastParams = muted;
    this.queuedParams = null;
    const tauri = getTauriInternals();
    if (!tauri) return;
    void tauri.invoke('mic_monitor_set_params', { params: muted }).catch(() => undefined);
  }

  private async installDisconnectListener(): Promise<void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const unlisten = await listen<NativeMonitorStatus>('mic-monitor-status', (event) => {
        const st = event.payload;
        if (!st) return;
        this.ngZone.run(() => {
          this.status.set(st);
          this.running.set(Boolean(st.running));
          if (!st.running) {
            this.stopPitchPollLoop();
            this.pitchTelemetryActive.set(false);
          }
          if (st.error) {
            this.error.set(st.error);
          }
          if (!st.running && st.error) {
            this.disconnected.next(st);
          }
        });
      });
      this.unlistenStatus = unlisten;
    } catch {
      // Event API unavailable in browser mode.
    }
  }

  private async flushParams(params: NativeMonitorParams): Promise<void> {
    const tauri = getTauriInternals();
    if (!tauri || !this.running()) return;

    this.paramsInFlight = true;
    try {
      await tauri.invoke('mic_monitor_set_params', { params });
    } catch {
      // Ignore transient IPC errors while stopping
    } finally {
      this.paramsInFlight = false;
      const next = this.queuedParams;
      this.queuedParams = null;
      if (next && this.running()) {
        void this.flushParams(next);
      }
    }
  }
}