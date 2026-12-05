import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import { AudioPlayerService } from './audio-player.service';
import { MicCalibrationEngine } from './mic-calibration.engine';
import { MicFeedbackGuard } from './mic-feedback-guard';
import {
  ExtendedAudioTrackConstraints,
  GATE_ATTACK_TC_S,
  GATE_HOLD_MS,
  GATE_HYSTERESIS_DB,
  GATE_RELEASE_TC_S,
  LivePitchSnapshot,
  LiveRegisterSnapshot,
  MIC_AEC_KEY,
  MIC_CAL_EQ_ENABLED_KEY,
  MIC_CAL_LEVELER_ENABLED_KEY,
  MIC_CAPTURE_MODE_KEY,
  MIC_DEVICE_KEY,
  MIC_FEEDBACK_GUARD_KEY,
  MIC_GATE_ENABLED_KEY,
  MIC_GATE_THRESHOLD_KEY,
  MIC_INPUT_TRIM_DB_KEY,
  MIC_MATCH_MIX_ENABLED_KEY,
  MIC_MONITOR_ENABLED_KEY,
  MIC_MONITOR_VOLUME_KEY,
  MIC_SENSITIVITY_KEY,
  MicCalibrationResult,
  MicCalibrationStage,
  MicCaptureMode,
  MicDeviceOption,
  MicFeedbackAlert,
  MicMonitorInsertBus,
  MicPermissionState,
  MicSensitivity,
  SENSITIVITY_PRESETS,
  VocalRegisterEstimate,
  WORKLET_URL,
  WorkletPitchMessage,
  buildProfileKey,
  clamp,
  dbToLinear,
  estimateVocalRegister,
  formatFreqShort,
  hzToFractionalMidi,
  midiToNoteName,
  readFullBandStats,
  readStorage,
  readStoredCaptureMode,
  readStoredNumber,
  readStoredProfiles,
  readStoredSensitivity,
  roundHalf,
  writeStorage,
  writeStoredProfiles,
} from './mic-pitch.util';
import {
  NativeMicMonitorService,
  defaultNativeMonitorParams,
} from './native-mic-monitor.service';
import { ToastService } from './toast.service';

export type {
  LivePitchSnapshot,
  LiveRegisterSnapshot,
  MicCalibrationResult,
  MicCalibrationStage,
  MicCaptureMode,
  MicDeviceOption,
  MicFeedbackAlert,
  MicMonitorInsertBus,
  MicPermissionState,
  MicSensitivity,
  VocalRegisterEstimate,
};
export { hzToFractionalMidi, midiToNoteName };

/**
 * Zero-latency soft-clipper transfer curve: transparent 1:1 up to 0.85 (-1.4 dBFS),
 * then smoothly saturates toward 0.98 (-0.17 dBFS) without a 6 ms compressor lookahead buffer.
 */
function makeZeroLatencySoftClipperCurve(): Float32Array<ArrayBuffer> {
  const samples = 2048;
  const curve = new Float32Array(samples);
  const knee = 0.85;
  const ceiling = 0.98;
  const headroom = ceiling - knee;
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    const ax = Math.abs(x);
    if (ax <= knee) {
      curve[i] = x;
    } else {
      const over = (ax - knee) / headroom;
      curve[i] = Math.sign(x) * (knee + headroom * Math.tanh(over));
    }
  }
  return curve;
}

const SOFT_CLIPPER_CURVE = makeZeroLatencySoftClipperCurve();

function cleanEndpointHint(label: string | null | undefined): string | null {
  const cleaned = (label ?? '').replace(/^(default|communications)\s*-\s*/i, '').trim();
  if (!cleaned || /^default microphone$/i.test(cleaned) || /^system default$/i.test(cleaned)) {
    return null;
  }
  return cleaned;
}

@Injectable({ providedIn: 'root' })
export class MicPitchService {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly nativeMonitor = inject(NativeMicMonitorService);

  readonly supported = signal(
    typeof navigator !== 'undefined' &&
      typeof window !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia &&
      typeof AudioWorkletNode !== 'undefined',
  );

  readonly active = signal(false);
  readonly starting = signal(false);
  readonly permissionState = signal<MicPermissionState>('unknown');
  readonly error = signal('');

  readonly devices = signal<MicDeviceOption[]>([]);
  readonly selectedDeviceId = signal(readStorage(MIC_DEVICE_KEY) ?? '');
  readonly sensitivity = signal<MicSensitivity>(readStoredSensitivity());
  readonly captureMode = signal<MicCaptureMode>(readStoredCaptureMode());
  readonly echoCancellation = signal(readStorage(MIC_AEC_KEY) === 'true');

  readonly activeTrackLabel = signal('');
  readonly activeCaptureMeta = signal('');
  readonly estimatedWebAudioLatencyMs = signal<number | null>(null);

  // Live Vocal Monitoring, Gain Calibration, Mix-Level Tracking, Feedback Guard & Optional Noise Gate
  readonly monitorEnabled = signal(readStorage(MIC_MONITOR_ENABLED_KEY) === 'true');
  readonly monitorVolume = signal(readStoredNumber(MIC_MONITOR_VOLUME_KEY, 1.0, 0, 1.5));
  readonly inputTrimDb = signal(readStoredNumber(MIC_INPUT_TRIM_DB_KEY, -8, -24, 12));
  readonly matchMixLoudness = signal(readStorage(MIC_MATCH_MIX_ENABLED_KEY) !== 'false');
  readonly feedbackGuardEnabled = signal(readStorage(MIC_FEEDBACK_GUARD_KEY) !== 'false');
  readonly feedbackAlert = signal<MicFeedbackAlert | null>(null);
  readonly noiseGateEnabled = signal(readStorage(MIC_GATE_ENABLED_KEY) === 'true');
  readonly gateThresholdDb = signal(readStoredNumber(MIC_GATE_THRESHOLD_KEY, -54, -68, -20));
  readonly gateOpen = signal(true);

  readonly appliedMixMatchDb = computed(() =>
    this.matchMixLoudness() ? this.audioPlayer.playbackMixMatchDb() : 0,
  );

  readonly mixMatchReason = computed(() =>
    this.matchMixLoudness() ? this.audioPlayer.playbackMixMatchReason() : 'Fixed manual gain',
  );

  readonly activeMonitorEngine = computed<'native' | 'webaudio' | 'off'>(() => {
    if (!this.active() || !this.monitorEnabled()) return 'off';
    return this.nativeMonitor.running() ? 'native' : 'webaudio';
  });

  readonly activeLatencyBadge = computed(() => {
    if (!this.active() || !this.monitorEnabled()) return '';
    if (this.nativeMonitor.running()) {
      return this.nativeMonitor.latencyBadgeText();
    }
    const webMs = this.estimatedWebAudioLatencyMs();
    return webMs ? `Web Audio ~${webMs} ms` : 'Web Audio';
  });

  // 2-Stage Studio Mic Calibration (per device + captureMode)
  private readonly savedProfiles = signal<Record<string, MicCalibrationResult>>(
    readStoredProfiles(),
  );
  readonly calibrating = signal(false);
  readonly calibrationStage = signal<MicCalibrationStage>('idle');
  readonly calibrationProgress = signal(0);
  readonly calibrationMessage = signal('');
  readonly lastCalibration = signal<MicCalibrationResult | null>(null);
  readonly calibrationEqEnabled = signal(readStorage(MIC_CAL_EQ_ENABLED_KEY) !== 'false');
  readonly calibrationLevelerEnabled = signal(readStorage(MIC_CAL_LEVELER_ENABLED_KEY) !== 'false');
  readonly isClipping = signal(false);

  readonly inputLevel = signal(0);
  readonly rmsDb = signal(-96);
  readonly isSinging = signal(false);
  readonly detectedHz = signal<number | null>(null);
  readonly detectedMidi = signal<number | null>(null);
  readonly detectedNote = signal<string | null>(null);
  readonly clarity = signal(0);

  readonly monitorGraphRevision = signal(0);

  readonly activeProfileKey = computed(() =>
    buildProfileKey(this.selectedDeviceId(), this.captureMode()),
  );

  readonly activeDeviceLabel = computed(() => {
    const liveLabel = this.activeTrackLabel().trim();
    if (this.active() && liveLabel) return liveLabel;
    const id = this.selectedDeviceId();
    const list = this.devices();
    if (!id) return list[0]?.label || 'Default microphone';
    return list.find((d) => d.deviceId === id)?.label || 'Default microphone';
  });

  readonly calibrationSummaryText = computed(() => {
    const cal = this.lastCalibration();
    if (!cal) return '';
    const fmt = (v: number): string => `${v > 0 ? '+' : ''}${v} dB`;
    return [
      `Trim ${fmt(cal.appliedTrimDb)}`,
      `Mud ${fmt(cal.lowEqDb)}`,
      `Clarity ${fmt(cal.presenceEqDb)}`,
      `Air ${fmt(cal.airEqDb)}`,
      `Leveler ${cal.levelerRatio}:1`,
    ].join(' · ');
  });

  private readonly feedbackGuard = new MicFeedbackGuard();
  private readonly calibration = new MicCalibrationEngine({
    onStageChange: (stage, message) => {
      this.calibrating.set(stage !== 'idle');
      this.calibrationStage.set(stage);
      this.calibrationMessage.set(message);
    },
    onProgress: (progress) => {
      this.calibrationProgress.set(progress);
    },
    onComplete: (result, message) => {
      this.calibrating.set(false);
      this.calibrationStage.set('idle');
      this.savedProfiles.update((cur) => {
        const next = { ...cur, [result.profileKey]: result };
        writeStoredProfiles(next);
        return next;
      });
      this.lastCalibration.set(result);
      this.setInputTrimDb(result.appliedTrimDb);
      this.setMonitorVolume(1.0);
      this.setGateThresholdDb(result.recommendedGateDb);
      this.setCalibrationEqEnabled(true);
      this.setCalibrationLevelerEnabled(true);
      this.applyCalibrationChain();
      this.resumePlaybackIfPausedForCal();
      this.calibrationMessage.set(message);
    },
    onAbort: (message) => {
      const wasCalibrating = this.calibrating();
      this.calibrating.set(false);
      this.calibrationStage.set('idle');
      this.calibrationMessage.set(message);
      if (wasCalibrating) {
        this.applyCalibrationChain();
        this.resumePlaybackIfPausedForCal();
      }
    },
  });

  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private analysisHpFilter: BiquadFilterNode | null = null;
  private analysisLpFilter: BiquadFilterNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private silentSink: GainNode | null = null;
  private calAnalyser: AnalyserNode | null = null;
  private calFreqBins: Float32Array<ArrayBuffer> | null = null;
  private calTimeBins: Float32Array<ArrayBuffer> | null = null;

  private inputTrimGain: GainNode | null = null;
  private calHpf: BiquadFilterNode | null = null;
  private calLowEq: BiquadFilterNode | null = null;
  private calPresenceEq: BiquadFilterNode | null = null;
  private calAirEq: BiquadFilterNode | null = null;
  private calLeveler: DynamicsCompressorNode | null = null;
  private calLevelerMakeup: GainNode | null = null;
  private levelerRouted = false;
  private noiseGateGain: GainNode | null = null;
  private monitorInsertIn: GainNode | null = null;
  private monitorInsertOut: GainNode | null = null;
  private mixMatchGain: GainNode | null = null;
  private monitorGain: GainNode | null = null;
  private monitorSoftClipper: WaveShaperNode | null = null;
  private outputDeviceId = '';

  private startSeq = 0;
  private nativeSyncSeq = 0;
  private clipHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private pausedPlaybackForCal = false;

  // Hysteresis, noise-floor & optional gate state
  private noiseFloorDb = -62;
  private voicedStartPerfMs: number | null = null;
  private lastVoicedPerfMs = 0;
  private lastGateAbovePerfMs = 0;
  private gateIsCurrentlyOpen = true;
  private smoothedLevel = 0;
  private pitchHistory: number[] = [];
  private latestSnapshot: LivePitchSnapshot = {
    perfMs: 0,
    rmsDb: -96,
    level: 0,
    hz: null,
    midi: null,
    clarity: 0,
    isSinging: false,
  };

  private readonly onDeviceChange = (): void => {
    void this.refreshDevices();
  };

  constructor() {
    this.syncProfileForCurrentSetup(false);

    // Smoothly track Output Boost, ReplayGain, MIDI Trim, and untagged song loudness post-FX.
    effect(() => {
      const matchDb = this.appliedMixMatchDb();
      const isMicOn = this.active();
      untracked(() => {
        if (isMicOn) {
          this.applyMixMatchGain(matchDb);
        }
      });
    });

    // Keep Web Audio Live Monitor sink synced with AudioPlayerService.
    effect(() => {
      const sinkId = this.audioPlayer.outputDeviceId();
      untracked(() => {
        this.setOutputDevice(sinkId);
      });
    });

    // Coordinate native Windows WASAPI low-latency monitor lifecycle & prevent double audio.
    effect(() => {
      const isMicOn = this.active();
      const monOn = this.monitorEnabled();
      const canNative = this.nativeMonitor.canUseNative();
      const inLabel = this.activeTrackLabel();
      const inId = this.selectedDeviceId();
      const outId = this.audioPlayer.outputDeviceId();

      untracked(() => {
        void this.syncNativeMonitorLifecycle(isMicOn, monOn, canNative, inLabel, inId, outId);
      });
    });

    // Whenever native monitor starts or stops, immediately update Web Audio monitorGain to avoid echo.
    effect(() => {
      this.nativeMonitor.running();
      untracked(() => {
        this.applyMonitorGain();
      });
    });

    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', this.onDeviceChange);
    }
    this.destroyRef.onDestroy(() => {
      if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
        navigator.mediaDevices.removeEventListener('devicechange', this.onDeviceChange);
      }
      this.pausedPlaybackForCal = false;
      this.cancelCalibration();
      this.stop();
    });
  }

  getLiveSnapshot(): LivePitchSnapshot {
    return this.latestSnapshot;
  }

  getLiveRegisterSnapshot(comfortMidMidi?: number | null): LiveRegisterSnapshot | null {
    const hz = this.latestSnapshot.hz;
    if (!hz || !this.context || !this.calAnalyser || !this.calFreqBins) return null;
    return estimateVocalRegister(
      this.calAnalyser,
      this.calFreqBins,
      this.context.sampleRate,
      hz,
      comfortMidMidi,
    );
  }

  getMonitorInsertBus(): MicMonitorInsertBus | null {
    if (!this.context || !this.monitorInsertIn || !this.monitorInsertOut) return null;
    return {
      context: this.context,
      input: this.monitorInsertIn,
      output: this.monitorInsertOut,
    };
  }

  setExternalFxActive(active: boolean): void {
    if (!this.monitorInsertIn || !this.monitorInsertOut) return;
    try {
      this.monitorInsertIn.disconnect(this.monitorInsertOut);
    } catch {
      // Not directly connected
    }
    if (!active) {
      this.monitorInsertIn.connect(this.monitorInsertOut);
    }
  }

  setOutputDevice(id: string): void {
    const next = id || '';
    if (this.outputDeviceId === next && !this.context) return;
    this.outputDeviceId = next;
    const ctx = this.context as (AudioContext & {
      setSinkId?: (deviceId: string) => Promise<void>;
    }) | null;
    if (ctx?.setSinkId) {
      void ctx.setSinkId(next).catch(() => undefined);
    }
  }

  async refreshDevices(): Promise<MicDeviceOption[]> {
    if (!this.supported() || !navigator.mediaDevices?.enumerateDevices) {
      this.devices.set([]);
      return [];
    }
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const inputs = all
        .filter((d) => d.kind === 'audioinput')
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label:
            d.label?.trim() ||
            (d.deviceId === 'default' ? 'Default microphone' : `Microphone ${idx + 1}`),
        }));
      this.devices.set(inputs);
      return inputs;
    } catch {
      return this.devices();
    }
  }

  async setDevice(deviceId: string): Promise<void> {
    const next = deviceId || '';
    this.cancelCalibration();
    this.selectedDeviceId.set(next);
    writeStorage(MIC_DEVICE_KEY, next);
    this.syncProfileForCurrentSetup(true);
    if (this.active()) {
      await this.start(true);
    }
  }

  setSensitivity(mode: MicSensitivity): void {
    this.sensitivity.set(mode);
    writeStorage(MIC_SENSITIVITY_KEY, mode);
  }

  async setCaptureMode(mode: MicCaptureMode): Promise<void> {
    this.cancelCalibration();
    this.captureMode.set(mode);
    writeStorage(MIC_CAPTURE_MODE_KEY, mode);
    this.syncProfileForCurrentSetup(true);
    if (this.active()) {
      await this.start(true);
    }
  }

  async setEchoCancellation(enabled: boolean): Promise<void> {
    this.echoCancellation.set(enabled);
    writeStorage(MIC_AEC_KEY, String(enabled));
    if (this.active()) {
      await this.start(true);
    }
  }

  async setMonitorEnabled(enabled: boolean): Promise<void> {
    if (enabled) {
      this.feedbackAlert.set(null);
      this.feedbackGuard.reset();
    }
    this.monitorEnabled.set(enabled);
    writeStorage(MIC_MONITOR_ENABLED_KEY, String(enabled));

    let needRestart = false;
    if (enabled && this.echoCancellation()) {
      this.echoCancellation.set(false);
      writeStorage(MIC_AEC_KEY, 'false');
      needRestart = this.active();
    }

    if (enabled && (!this.active() || needRestart) && !this.starting()) {
      const ok = await this.start(needRestart);
      if (!ok) {
        this.monitorEnabled.set(false);
        writeStorage(MIC_MONITOR_ENABLED_KEY, 'false');
        return;
      }
    }
    this.applyMonitorGain();
  }

  setMonitorVolume(volume: number): void {
    const clamped = Number.isFinite(volume) ? clamp(volume, 0, 1.5) : 1.0;
    this.monitorVolume.set(clamped);
    writeStorage(MIC_MONITOR_VOLUME_KEY, String(clamped));
    this.applyMonitorGain();
  }

  setInputTrimDb(db: number): void {
    const clamped = Number.isFinite(db) ? roundHalf(clamp(db, -24, 12)) : -8;
    this.inputTrimDb.set(clamped);
    writeStorage(MIC_INPUT_TRIM_DB_KEY, String(clamped));
    this.applyInputTrim();
  }

  setMatchMixLoudness(enabled: boolean): void {
    this.matchMixLoudness.set(enabled);
    writeStorage(MIC_MATCH_MIX_ENABLED_KEY, String(enabled));
    this.applyMixMatchGain(this.appliedMixMatchDb());
  }

  setFeedbackGuardEnabled(enabled: boolean): void {
    this.feedbackGuardEnabled.set(enabled);
    writeStorage(MIC_FEEDBACK_GUARD_KEY, String(enabled));
    this.feedbackGuard.reset();
    if (!enabled) {
      this.feedbackAlert.set(null);
    }
  }

  dismissFeedbackAlert(): void {
    this.feedbackAlert.set(null);
  }

  async resumeAfterFeedback(attenuateVolume = true): Promise<void> {
    if (attenuateVolume) {
      const lowered = Math.round(clamp(this.monitorVolume() * 0.78, 0.24, 1.5) * 50) / 50;
      this.setMonitorVolume(lowered);
    }
    this.feedbackAlert.set(null);
    this.feedbackGuard.reset();
    await this.setMonitorEnabled(true);
  }

  setCalibrationEqEnabled(enabled: boolean): void {
    this.calibrationEqEnabled.set(enabled);
    writeStorage(MIC_CAL_EQ_ENABLED_KEY, String(enabled));
    this.applyCalibrationChain();
  }

  setCalibrationLevelerEnabled(enabled: boolean): void {
    this.calibrationLevelerEnabled.set(enabled);
    writeStorage(MIC_CAL_LEVELER_ENABLED_KEY, String(enabled));
    this.applyCalibrationChain();
  }

  setNoiseGateEnabled(enabled: boolean): void {
    this.noiseGateEnabled.set(enabled);
    writeStorage(MIC_GATE_ENABLED_KEY, String(enabled));
    if (!enabled) {
      this.gateIsCurrentlyOpen = true;
      this.gateOpen.set(true);
      if (this.noiseGateGain && this.context) {
        this.noiseGateGain.gain.setTargetAtTime(1, this.context.currentTime, 0.015);
      }
    }
  }

  setGateThresholdDb(db: number): void {
    const clamped = Number.isFinite(db) ? Math.round(clamp(db, -68, -20)) : -54;
    this.gateThresholdDb.set(clamped);
    writeStorage(MIC_GATE_THRESHOLD_KEY, String(clamped));
  }

  async startCalibration(): Promise<void> {
    if (this.calibrating()) {
      this.cancelCalibration();
      return;
    }

    if (!this.active()) {
      const ok = await this.start();
      if (!ok) return;
    }

    if (this.audioPlayer.isPlaying()) {
      this.pausedPlaybackForCal = true;
      this.audioPlayer.pause();
    } else {
      this.pausedPlaybackForCal = false;
    }

    this.feedbackGuard.reset();
    this.calibration.start({
      profileKey: this.activeProfileKey(),
      deviceLabel: this.activeDeviceLabel(),
      captureMode: this.captureMode(),
    });

    this.applyCalibrationChain();
    if (this.noiseGateGain && this.context) {
      this.gateIsCurrentlyOpen = true;
      this.gateOpen.set(true);
      this.noiseGateGain.gain.setTargetAtTime(1, this.context.currentTime, 0.015);
    }
  }

  cancelCalibration(message = ''): void {
    this.calibration.cancel(message);
  }

  resetCalibration(): void {
    this.cancelCalibration();
    const key = this.activeProfileKey();
    this.savedProfiles.update((cur) => {
      if (!(key in cur)) return cur;
      const next = { ...cur };
      delete next[key];
      writeStoredProfiles(next);
      return next;
    });
    this.lastCalibration.set(null);
    this.calibrationMessage.set('');
    this.setInputTrimDb(-8);
    this.setMonitorVolume(1.0);
    this.applyCalibrationChain();
  }

  async start(forceRestart = false): Promise<boolean> {
    if (!this.supported()) {
      this.error.set('Microphone input is not supported in this browser.');
      this.permissionState.set('error');
      return false;
    }
    if (this.active() && !forceRestart) return true;
    if (this.starting() && !forceRestart) return false;

    const seq = ++this.startSeq;
    this.teardownGraph();
    this.starting.set(true);
    this.error.set('');

    try {
      const deviceId = this.selectedDeviceId();
      const mode = this.captureMode();
      const audioConstraints: ExtendedAudioTrackConstraints = {
        echoCancellation: this.echoCancellation(),
        autoGainControl: false,
        noiseSuppression: mode === 'denoise',
        voiceIsolation: mode === 'os-voice' || mode === 'denoise',
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      };

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      } catch (firstErr) {
        if (!deviceId) throw firstErr;
        const fallbackConstraints: ExtendedAudioTrackConstraints = { ...audioConstraints };
        delete fallbackConstraints.deviceId;
        stream = await navigator.mediaDevices.getUserMedia({
          audio: fallbackConstraints,
          video: false,
        });
        this.selectedDeviceId.set('');
        writeStorage(MIC_DEVICE_KEY, '');
        this.syncProfileForCurrentSetup(true);
      }

      if (seq !== this.startSeq) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }

      const audioTrack = stream.getAudioTracks()[0];
      const settings = audioTrack?.getSettings?.();
      const trackSr =
        typeof settings?.sampleRate === 'number' &&
        settings.sampleRate >= 16000 &&
        settings.sampleRate <= 96000
          ? settings.sampleRate
          : undefined;

      let context: AudioContext;
      try {
        context = new AudioContext({
          latencyHint: 0,
          ...(trackSr ? { sampleRate: trackSr } : {}),
        });
      } catch {
        try {
          context = new AudioContext({
            latencyHint: 'interactive',
            ...(trackSr ? { sampleRate: trackSr } : {}),
          });
        } catch {
          context = new AudioContext({ latencyHint: 'interactive' });
        }
      }

      const sinkCtx = context as AudioContext & {
        setSinkId?: (deviceId: string) => Promise<void>;
      };
      if (this.outputDeviceId && sinkCtx.setSinkId) {
        void sinkCtx.setSinkId(this.outputDeviceId).catch(() => undefined);
      }

      await context.audioWorklet.addModule(WORKLET_URL);
      if (seq !== this.startSeq) {
        stream.getTracks().forEach((t) => t.stop());
        void context.close().catch(() => undefined);
        return false;
      }

      if (context.state === 'suspended') {
        await context.resume();
      }

      this.buildAudioGraph(context, stream, seq);

      audioTrack?.addEventListener(
        'ended',
        () => {
          if (seq === this.startSeq && this.active()) {
            this.stop();
          }
        },
        { once: true },
      );

      const resolvedSr = Math.round((settings?.sampleRate ?? context.sampleRate) / 100) / 10;
      const chCount = settings?.channelCount ?? 1;
      this.activeTrackLabel.set(audioTrack?.label?.trim() || '');
      this.activeCaptureMeta.set(`${resolvedSr} kHz · ${chCount} ch`);

      this.resetTelemetry();
      this.applyCalibrationChain();
      this.updateReportedLatency();
      this.permissionState.set('granted');
      this.active.set(true);
      this.monitorGraphRevision.update((v) => v + 1);
      void this.refreshDevices();
      return true;
    } catch (err) {
      if (seq !== this.startSeq) return false;
      this.teardownGraph();
      const domErr = err as { name?: string; message?: string } | null;
      if (domErr?.name === 'NotAllowedError' || domErr?.name === 'PermissionDeniedError') {
        this.permissionState.set('denied');
        this.error.set('Microphone permission denied. Allow mic access in browser settings.');
      } else if (domErr?.name === 'NotFoundError' || domErr?.name === 'DevicesNotFoundError') {
        this.permissionState.set('error');
        this.error.set('No microphone detected. Connect a mic and try again.');
      } else {
        this.permissionState.set('error');
        this.error.set(domErr?.message || 'Could not start microphone input.');
      }
      return false;
    } finally {
      if (seq === this.startSeq) {
        this.starting.set(false);
      }
    }
  }

  stop(): void {
    this.pausedPlaybackForCal = false;
    this.cancelCalibration();
    this.feedbackGuard.reset();
    this.startSeq++;
    this.nativeSyncSeq++;
    void this.nativeMonitor.stop();
    this.teardownGraph();
    this.starting.set(false);
    this.active.set(false);
    this.activeTrackLabel.set('');
    this.activeCaptureMeta.set('');
    this.estimatedWebAudioLatencyMs.set(null);
    this.resetTelemetry();
    this.monitorGraphRevision.update((v) => v + 1);
  }

  private async syncNativeMonitorLifecycle(
    isMicOn: boolean,
    monOn: boolean,
    canNative: boolean,
    inLabel: string,
    inId: string,
    outId: string,
  ): Promise<void> {
    const seq = ++this.nativeSyncSeq;
    if (!isMicOn || !monOn || !canNative) {
      if (this.nativeMonitor.running()) {
        await this.nativeMonitor.stop();
      }
      this.applyMonitorGain();
      return;
    }

    const inputHint =
      cleanEndpointHint(inLabel) ??
      cleanEndpointHint(this.devices().find((d) => d.deviceId === inId)?.label);
    const outputHint = await this.resolveOutputLabelHint(outId);
    if (seq !== this.nativeSyncSeq) return;

    const cal = this.lastCalibration();
    const bypass = this.calibrating();
    const started = await this.nativeMonitor.start(inputHint, outputHint, {
      ...defaultNativeMonitorParams(),
      monitorEnabled: true,
      monitorVolume: this.monitorVolume(),
      inputTrimDb: this.inputTrimDb(),
      mixMatchDb: this.appliedMixMatchDb(),
      calEqEnabled: !bypass && Boolean(cal && this.calibrationEqEnabled()),
      calLowEqDb: cal?.lowEqDb ?? 0,
      calPresenceEqDb: cal?.presenceEqDb ?? 0,
      calAirEqDb: cal?.airEqDb ?? 0,
      calLevelerEnabled: !bypass && Boolean(cal && this.calibrationLevelerEnabled()),
      calLevelerThresholdDb: cal?.levelerThresholdDb ?? -17,
      calLevelerRatio: cal?.levelerRatio ?? 1.8,
      calLevelerMakeupDb: cal?.levelerMakeupDb ?? 0.4,
      noiseGateEnabled: !bypass && this.noiseGateEnabled(),
      gateThresholdDb: this.gateThresholdDb(),
    });
    if (seq !== this.nativeSyncSeq) {
      if (started) void this.nativeMonitor.stop();
      return;
    }
    this.applyMonitorGain();
  }

  private async resolveOutputLabelHint(outputDeviceId: string): Promise<string | null> {
    if (!outputDeviceId || !navigator.mediaDevices?.enumerateDevices) return null;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const match = all.find((d) => d.kind === 'audiooutput' && d.deviceId === outputDeviceId);
      return cleanEndpointHint(match?.label);
    } catch {
      return null;
    }
  }

  private buildAudioGraph(context: AudioContext, stream: MediaStream, seq: number): void {
    const source = context.createMediaStreamSource(stream);

    const calAnalyser = context.createAnalyser();
    calAnalyser.fftSize = 2048;
    calAnalyser.smoothingTimeConstant = 0.45;
    source.connect(calAnalyser);

    const analysisHp = context.createBiquadFilter();
    analysisHp.type = 'highpass';
    analysisHp.frequency.value = 85;
    analysisHp.Q.value = 0.707;

    const analysisLp = context.createBiquadFilter();
    analysisLp.type = 'lowpass';
    analysisLp.frequency.value = 3200;
    analysisLp.Q.value = 0.707;

    const worklet = new AudioWorkletNode(context, 'mic-pitch-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });

    const silentSink = context.createGain();
    silentSink.gain.value = 0;

    source
      .connect(analysisHp)
      .connect(analysisLp)
      .connect(worklet)
      .connect(silentSink)
      .connect(context.destination);

    const inputTrimGain = context.createGain();
    inputTrimGain.gain.value = dbToLinear(this.inputTrimDb());

    const calHpf = context.createBiquadFilter();
    calHpf.type = 'highpass';
    calHpf.frequency.value = 10;
    calHpf.Q.value = 0.707;

    const calLowEq = context.createBiquadFilter();
    calLowEq.type = 'peaking';
    calLowEq.frequency.value = 220;
    calLowEq.Q.value = 0.9;
    calLowEq.gain.value = 0;

    const calPresenceEq = context.createBiquadFilter();
    calPresenceEq.type = 'peaking';
    calPresenceEq.frequency.value = 3400;
    calPresenceEq.Q.value = 1.0;
    calPresenceEq.gain.value = 0;

    const calAirEq = context.createBiquadFilter();
    calAirEq.type = 'highshelf';
    calAirEq.frequency.value = 7500;
    calAirEq.gain.value = 0;

    const calLeveler = context.createDynamicsCompressor();
    calLeveler.threshold.value = 0;
    calLeveler.knee.value = 18;
    calLeveler.ratio.value = 1;
    calLeveler.attack.value = 0.012;
    calLeveler.release.value = 0.16;

    const calLevelerMakeup = context.createGain();
    calLevelerMakeup.gain.value = 1;
    calLeveler.connect(calLevelerMakeup);

    const noiseGateGain = context.createGain();
    noiseGateGain.gain.value = this.noiseGateEnabled() ? 0 : 1;

    const monitorInsertIn = context.createGain();
    monitorInsertIn.gain.value = 1;

    const monitorInsertOut = context.createGain();
    monitorInsertOut.gain.value = 1;
    monitorInsertIn.connect(monitorInsertOut);

    const mixMatchGain = context.createGain();
    mixMatchGain.gain.value = dbToLinear(this.appliedMixMatchDb());

    // Keep Web Audio monitor muted while native WASAPI owns audible monitoring.
    const monitorGain = context.createGain();
    monitorGain.gain.value =
      this.monitorEnabled() && !this.nativeMonitor.running() && !this.nativeMonitor.canUseNative()
        ? this.monitorVolume()
        : 0;

    const monitorSoftClipper = context.createWaveShaper();
    monitorSoftClipper.curve = SOFT_CLIPPER_CURVE;
    monitorSoftClipper.oversample = 'none';

    source
      .connect(inputTrimGain)
      .connect(calHpf)
      .connect(calLowEq)
      .connect(calPresenceEq)
      .connect(calAirEq);

    calAirEq.connect(noiseGateGain);
    this.levelerRouted = false;

    noiseGateGain.connect(monitorInsertIn);
    monitorInsertOut
      .connect(mixMatchGain)
      .connect(monitorGain)
      .connect(monitorSoftClipper)
      .connect(context.destination);

    worklet.port.onmessage = (event: MessageEvent<WorkletPitchMessage>) => {
      if (seq !== this.startSeq) return;
      this.handleWorkletFrame(event.data);
    };

    this.stream = stream;
    this.context = context;
    this.sourceNode = source;
    this.calAnalyser = calAnalyser;
    this.calFreqBins = new Float32Array(calAnalyser.frequencyBinCount);
    this.calTimeBins = new Float32Array(calAnalyser.fftSize);
    this.analysisHpFilter = analysisHp;
    this.analysisLpFilter = analysisLp;
    this.workletNode = worklet;
    this.silentSink = silentSink;
    this.inputTrimGain = inputTrimGain;
    this.calHpf = calHpf;
    this.calLowEq = calLowEq;
    this.calPresenceEq = calPresenceEq;
    this.calAirEq = calAirEq;
    this.calLeveler = calLeveler;
    this.calLevelerMakeup = calLevelerMakeup;
    this.noiseGateGain = noiseGateGain;
    this.monitorInsertIn = monitorInsertIn;
    this.monitorInsertOut = monitorInsertOut;
    this.mixMatchGain = mixMatchGain;
    this.monitorGain = monitorGain;
    this.monitorSoftClipper = monitorSoftClipper;
  }

  private syncLevelerRouting(shouldRoute: boolean): void {
    if (!this.calAirEq || !this.calLeveler || !this.calLevelerMakeup || !this.noiseGateGain) return;
    if (shouldRoute === this.levelerRouted) return;

    try {
      this.calAirEq.disconnect();
    } catch {
      // ignore
    }
    try {
      this.calLevelerMakeup.disconnect(this.noiseGateGain);
    } catch {
      // ignore
    }

    if (shouldRoute) {
      this.calAirEq.connect(this.calLeveler);
      this.calLevelerMakeup.connect(this.noiseGateGain);
    } else {
      this.calAirEq.connect(this.noiseGateGain);
    }
    this.levelerRouted = shouldRoute;
    this.updateReportedLatency();
  }

  private updateReportedLatency(): void {
    if (!this.context) {
      this.estimatedWebAudioLatencyMs.set(null);
      return;
    }
    const baseSec = Number.isFinite(this.context.baseLatency) ? this.context.baseLatency : 0;
    const outSec = Number.isFinite(this.context.outputLatency) ? this.context.outputLatency : 0;
    const levelerLookaheadMs = this.levelerRouted ? 6 : 0;
    const totalMs = Math.round((baseSec + outSec) * 1000 + levelerLookaheadMs);
    this.estimatedWebAudioLatencyMs.set(totalMs > 0 ? totalMs : null);
  }

  private syncProfileForCurrentSetup(applyTrimAndGate: boolean): void {
    const key = buildProfileKey(this.selectedDeviceId(), this.captureMode());
    const found = this.savedProfiles()[key] ?? null;
    this.lastCalibration.set(found);
    this.calibrationMessage.set('');
    if (found && applyTrimAndGate) {
      this.setInputTrimDb(found.appliedTrimDb);
      this.setGateThresholdDb(found.recommendedGateDb);
    }
    this.applyCalibrationChain();
  }

  private resumePlaybackIfPausedForCal(): void {
    if (!this.pausedPlaybackForCal) return;
    this.pausedPlaybackForCal = false;
    if (this.audioPlayer.hasMedia && !this.audioPlayer.isPlaying()) {
      void this.audioPlayer.play().catch(() => undefined);
    }
  }

  private applyInputTrim(): void {
    if (!this.inputTrimGain || !this.context) return;
    this.inputTrimGain.gain.setTargetAtTime(
      dbToLinear(this.inputTrimDb()),
      this.context.currentTime,
      0.015,
    );
  }

  private applyMixMatchGain(db: number): void {
    if (!this.mixMatchGain || !this.context) return;
    this.mixMatchGain.gain.setTargetAtTime(
      dbToLinear(clamp(db, -6, 12)),
      this.context.currentTime,
      0.04,
    );
  }

  private applyCalibrationChain(): void {
    if (!this.context) return;
    const now = this.context.currentTime;
    const bypass = this.calibrating();
    const cal = this.lastCalibration();
    const eqActive = !bypass && Boolean(cal && this.calibrationEqEnabled());
    const levActive = !bypass && Boolean(cal && this.calibrationLevelerEnabled());

    this.calHpf?.frequency.setTargetAtTime(eqActive ? 70 : 10, now, 0.025);
    this.calLowEq?.gain.setTargetAtTime(eqActive && cal ? cal.lowEqDb : 0, now, 0.025);
    this.calPresenceEq?.gain.setTargetAtTime(eqActive && cal ? cal.presenceEqDb : 0, now, 0.025);
    this.calAirEq?.gain.setTargetAtTime(eqActive && cal ? cal.airEqDb : 0, now, 0.025);

    this.syncLevelerRouting(levActive);

    if (this.calLeveler && this.calLevelerMakeup) {
      if (levActive && cal) {
        this.calLeveler.threshold.setTargetAtTime(cal.levelerThresholdDb, now, 0.025);
        this.calLeveler.ratio.setTargetAtTime(cal.levelerRatio, now, 0.025);
        this.calLevelerMakeup.gain.setTargetAtTime(dbToLinear(cal.levelerMakeupDb), now, 0.025);
      } else {
        this.calLeveler.threshold.setTargetAtTime(0, now, 0.025);
        this.calLeveler.ratio.setTargetAtTime(1, now, 0.025);
        this.calLevelerMakeup.gain.setTargetAtTime(1, now, 0.025);
      }
    }
  }

  private applyMonitorGain(): void {
    if (!this.monitorGain || !this.context) return;
    // Silence Web Audio monitor whenever Rust WASAPI is actively rendering to prevent double-monitoring.
    const target =
      this.monitorEnabled() && !this.nativeMonitor.running() ? this.monitorVolume() : 0;
    this.monitorGain.gain.setTargetAtTime(target, this.context.currentTime, 0.015);
  }

  private teardownGraph(): void {
    if (this.clipHoldTimer !== null) {
      clearTimeout(this.clipHoldTimer);
      this.clipHoldTimer = null;
    }
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try {
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    const nodes: Array<AudioNode | null> = [
      this.sourceNode,
      this.calAnalyser,
      this.analysisHpFilter,
      this.analysisLpFilter,
      this.silentSink,
      this.inputTrimGain,
      this.calHpf,
      this.calLowEq,
      this.calPresenceEq,
      this.calAirEq,
      this.calLeveler,
      this.calLevelerMakeup,
      this.noiseGateGain,
      this.monitorInsertIn,
      this.monitorInsertOut,
      this.mixMatchGain,
      this.monitorGain,
      this.monitorSoftClipper,
    ];
    for (const node of nodes) {
      if (!node) continue;
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    }
    this.sourceNode = null;
    this.calAnalyser = null;
    this.calFreqBins = null;
    this.calTimeBins = null;
    this.analysisHpFilter = null;
    this.analysisLpFilter = null;
    this.silentSink = null;
    this.inputTrimGain = null;
    this.calHpf = null;
    this.calLowEq = null;
    this.calPresenceEq = null;
    this.calAirEq = null;
    this.calLeveler = null;
    this.calLevelerMakeup = null;
    this.levelerRouted = false;
    this.noiseGateGain = null;
    this.monitorInsertIn = null;
    this.monitorInsertOut = null;
    this.mixMatchGain = null;
    this.monitorGain = null;
    this.monitorSoftClipper = null;

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.context) {
      const ctx = this.context;
      this.context = null;
      void ctx.close().catch(() => undefined);
    }
  }

  private resetTelemetry(): void {
    const startGateOpen = !this.noiseGateEnabled();
    this.feedbackGuard.reset();
    this.noiseFloorDb = -62;
    this.voicedStartPerfMs = null;
    this.lastVoicedPerfMs = 0;
    this.lastGateAbovePerfMs = 0;
    this.gateIsCurrentlyOpen = startGateOpen;
    this.smoothedLevel = 0;
    this.pitchHistory = [];
    this.gateOpen.set(startGateOpen);
    this.isClipping.set(false);
    this.inputLevel.set(0);
    this.rmsDb.set(-96);
    this.isSinging.set(false);
    this.detectedHz.set(null);
    this.detectedMidi.set(null);
    this.detectedNote.set(null);
    this.clarity.set(0);
    this.latestSnapshot = {
      perfMs: performance.now(),
      rmsDb: -96,
      level: 0,
      hz: null,
      midi: null,
      clarity: 0,
      isSinging: false,
    };
  }

  private updateNoiseGate(db: number, frameVoiced: boolean, now: number): void {
    if (this.calibrating() || !this.noiseGateEnabled()) {
      if (!this.gateIsCurrentlyOpen) {
        this.gateIsCurrentlyOpen = true;
        this.gateOpen.set(true);
        if (this.noiseGateGain && this.context) {
          this.noiseGateGain.gain.setTargetAtTime(1, this.context.currentTime, 0.015);
        }
      }
      return;
    }

    const openThresh = this.gateThresholdDb();
    const closeThresh = openThresh - GATE_HYSTERESIS_DB;

    let nextOpen = this.gateIsCurrentlyOpen;
    if (db >= openThresh || frameVoiced) {
      this.lastGateAbovePerfMs = now;
      nextOpen = true;
    } else if (nextOpen && db < closeThresh && now - this.lastGateAbovePerfMs >= GATE_HOLD_MS) {
      nextOpen = false;
    }

    if (nextOpen !== this.gateIsCurrentlyOpen) {
      this.gateIsCurrentlyOpen = nextOpen;
      this.gateOpen.set(nextOpen);
      if (this.noiseGateGain && this.context) {
        const tc = nextOpen ? GATE_ATTACK_TC_S : GATE_RELEASE_TC_S;
        this.noiseGateGain.gain.setTargetAtTime(nextOpen ? 1 : 0, this.context.currentTime, tc);
      }
    }
  }

  private tripFeedbackMute(frequencyHz: number, now: number): void {
    // Hard-mute both native Rust WASAPI and Web Audio simultaneously.
    this.nativeMonitor.hardMuteImmediate();
    if (this.monitorGain && this.context) {
      const audioNow = this.context.currentTime;
      this.monitorGain.gain.cancelScheduledValues(audioNow);
      this.monitorGain.gain.setValueAtTime(0, audioNow);
    }

    this.feedbackGuard.reset();
    this.monitorEnabled.set(false);
    writeStorage(MIC_MONITOR_ENABLED_KEY, 'false');
    this.feedbackAlert.set({ frequencyHz, triggeredAtMs: now });
    this.toast.error(
      `Feedback detected (${formatFreqShort(frequencyHz)}) — Live monitor muted to protect your ears.`,
    );
  }

  private handleWorkletFrame(frame: WorkletPitchMessage): void {
    const now = performance.now();
    const preset = SENSITIVITY_PRESETS[this.sensitivity()];
    const workletDb = Number.isFinite(frame.rmsDb) ? clamp(frame.rmsDb, -96, 0) : -96;
    const fullBand = readFullBandStats(this.calAnalyser, this.calTimeBins);
    const rawDb = fullBand ? fullBand.rmsDb : workletDb;
    const rawPeak = Math.max(
      Number.isFinite(frame.peak) ? frame.peak : 0,
      fullBand ? fullBand.peak : 0,
    );

    if (rawPeak >= 0.96) {
      this.isClipping.set(true);
      if (this.clipHoldTimer !== null) clearTimeout(this.clipHoldTimer);
      this.clipHoldTimer = setTimeout(() => {
        this.clipHoldTimer = null;
        this.isClipping.set(false);
      }, 900);
    }

    const postTrimDb = clamp(rawDb + this.inputTrimDb(), -96, 0);

    if (
      this.monitorEnabled() &&
      this.feedbackGuardEnabled() &&
      !this.calibrating() &&
      this.calAnalyser &&
      this.calFreqBins &&
      this.context
    ) {
      const ringingHz = this.feedbackGuard.inspect({
        analyser: this.calAnalyser,
        freqBins: this.calFreqBins,
        sampleRate: this.context.sampleRate,
        rawDb,
        postTrimDb,
        now,
      });
      if (ringingHz !== null) {
        this.tripFeedbackMute(ringingHz, now);
      }
    }

    if (this.calibration.isRunning) {
      this.calibration.processFrame({
        now,
        rawDb,
        rawPeak,
        rmsLin: fullBand ? fullBand.rms : frame.rms,
        voiced: frame.voiced,
        clarity: frame.clarity,
        hz: frame.hz,
        analyser: this.calAnalyser,
        freqBins: this.calFreqBins,
        sampleRate: this.context?.sampleRate ?? 48000,
      });
    }

    const rawLevel = clamp((postTrimDb + 54) / 48, 0, 1);
    this.smoothedLevel =
      rawLevel > this.smoothedLevel
        ? this.smoothedLevel * 0.45 + rawLevel * 0.55
        : this.smoothedLevel * 0.8 + rawLevel * 0.2;

    const effectiveFloorThreshold = Math.max(
      preset.rmsDbThreshold,
      Math.min(-18, this.noiseFloorDb + preset.noiseMarginDb),
    );
    const frameVoiced =
      frame.voiced &&
      frame.hz > 0 &&
      workletDb >= effectiveFloorThreshold &&
      frame.clarity >= preset.clarityThreshold;

    this.updateNoiseGate(rawDb, frameVoiced, now);

    if (!frameVoiced && rawDb < -16) {
      const alpha = rawDb < this.noiseFloorDb ? 0.08 : 0.012;
      this.noiseFloorDb = this.noiseFloorDb * (1 - alpha) + rawDb * alpha;
    }

    let singingNow = this.isSinging();
    if (frameVoiced) {
      this.lastVoicedPerfMs = now;
      if (this.voicedStartPerfMs === null) {
        this.voicedStartPerfMs = now;
      }
      if (!singingNow && now - this.voicedStartPerfMs >= preset.attackMs) {
        singingNow = true;
      }
    } else {
      this.voicedStartPerfMs = null;
      if (singingNow && now - this.lastVoicedPerfMs >= preset.releaseMs) {
        singingNow = false;
      }
    }

    let finalHz: number | null = null;
    let finalMidi: number | null = null;
    let finalNote: string | null = null;
    if (frameVoiced) {
      const rawMidi = hzToFractionalMidi(frame.hz);
      this.pitchHistory.push(rawMidi);
      if (this.pitchHistory.length > 3) this.pitchHistory.shift();
      const sorted = [...this.pitchHistory].sort((a, b) => a - b);
      finalMidi = sorted[sorted.length >> 1];
      finalHz = 440 * 2 ** ((finalMidi - 69) / 12);
      finalNote = midiToNoteName(finalMidi);
    } else if (now - this.lastVoicedPerfMs > 180) {
      this.pitchHistory = [];
    }

    this.latestSnapshot = {
      perfMs: now,
      rmsDb: postTrimDb,
      level: this.smoothedLevel,
      hz: finalHz,
      midi: finalMidi,
      clarity: frame.clarity,
      isSinging: singingNow,
    };

    if (
      Math.abs(this.smoothedLevel - this.inputLevel()) >= 0.015 ||
      (this.smoothedLevel < 0.01 && this.inputLevel() !== 0)
    ) {
      this.inputLevel.set(this.smoothedLevel < 0.01 ? 0 : this.smoothedLevel);
    }
    this.rmsDb.set(Math.round(postTrimDb));
    this.clarity.set(frame.clarity);
    if (singingNow !== this.isSinging()) {
      this.isSinging.set(singingNow);
    }
    if (finalNote !== this.detectedNote()) {
      this.detectedNote.set(finalNote);
    }
    this.detectedHz.set(finalHz);
    this.detectedMidi.set(finalMidi);
  }
}