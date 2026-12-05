import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';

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
  error: string | null;
}

export interface NativeMonitorParams {
  monitorEnabled: boolean;
  monitorVolume: number;
  inputTrimDb: number;
  mixMatchDb: number;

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

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

const PREFER_NATIVE_KEY = 'kanta.mic.nativeMonitorEnabled';

function getTauriInternals(): TauriInternals | null {
  if (typeof globalThis === 'undefined') return null;
  const raw = (globalThis as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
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

  readonly isTauriRuntime = getTauriInternals() !== null;
  readonly supported = signal(false);
  readonly preferNative = signal(readPreferNative());
  readonly running = signal(false);
  readonly status = signal<NativeMonitorStatus | null>(null);
  readonly error = signal('');

  readonly canUseNative = computed(() => this.supported() && this.preferNative());

  readonly latencyBadgeText = computed(() => {
    const st = this.status();
    if (!this.running() || !st) return '';
    const ms = st.estimatedRoundtripMs > 0 ? `${st.estimatedRoundtripMs.toFixed(1)} ms` : 'Live';
    return st.lowLatencyShared ? `WASAPI ${ms}` : `Native ${ms}`;
  });

  private lastParams: NativeMonitorParams = defaultNativeMonitorParams();
  private paramsInFlight = false;
  private queuedParams: NativeMonitorParams | null = null;
  private startSeq = 0;

  constructor() {
    if (this.isTauriRuntime) {
      void this.probeSupport();
    }
    this.destroyRef.onDestroy(() => {
      void this.stop();
    });
  }

  setPreferNative(enabled: boolean): void {
    this.preferNative.set(enabled);
    writePreferNative(enabled);
    if (!enabled && this.running()) {
      void this.stop();
    }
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
    const tauri = getTauriInternals();
    const wasRunning = this.running();
    this.running.set(false);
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

  /** Immediately silences the Rust monitor output (used by Acoustic Feedback Guard). */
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