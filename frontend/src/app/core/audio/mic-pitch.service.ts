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
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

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
  LivePitchTracker,
  LiveRegisterSnapshot,
  MIC_AEC_KEY,
  MIC_CAL_EQ_ENABLED_KEY,
  MIC_CAL_LEVELER_ENABLED_KEY,
  MIC_CAPTURE_MODE_KEY,
  MIC_DEVICE_KEY,
  MIC_FEEDBACK_GUARD_KEY,
  MIC_GATE_ENABLED_KEY,
  MIC_GATE_THRESHOLD_KEY,
  MIC_PITCH_SYNC_OFFSET_MS_KEY,
  MIC_INPUT_CHANNEL_MODE_KEY,
  MIC_INPUT_TRIM_DB_KEY,
  MIC_MATCH_MIX_ENABLED_KEY,
  MIC_MONITOR_ENABLED_KEY,
  MIC_MONITOR_VOLUME_KEY,
  MIC_SENSITIVITY_KEY,
  MicCalibrationHint,
  MicCalibrationLiveTelemetry,
  MicCalibrationResult,
  MicCalibrationStage,
  MicCaptureMode,
  MicDeviceOption,
  MicFeedbackAlert,
  MicInputChannelMode,
  MicMonitorInsertBus,
  MicPermissionState,
  MicPitchSample,
  MicSensitivity,
  NativeFrameClock,
  PitchSampleRingBuffer,
  SENSITIVITY_PRESETS,
  VocalRegisterEstimate,
  WORKLET_URL,
  WorkletPitchMessage,
  buildProfileKey,
  clamp,
  dbToLinear,
  emptyCalibrationTelemetry,
  estimateVocalRegister,
  formatFreqShort,
  hzToFractionalMidi,
  inputChannelModeToNative,
  midiToNoteName,
  readFullBandStats,
  readStorage,
  readStoredCaptureMode,
  readStoredInputChannelMode,
  readStoredNumber,
  readStoredProfiles,
  readStoredSensitivity,
  roundHalf,
  shouldAcceptNativeSeq,
  writeStorage,
  writeStoredProfiles,
} from './mic-pitch.util';
import {
  computeSpectralBleedMetrics,
  evaluateBleedGate,
} from './pitch-guide.util';
import {
  NativeMicMonitorService,
  NativePitchTelemetryFrame,
  defaultNativeMonitorParams,
} from './native-mic-monitor.service';
import { MonotonicPlayheadClock } from './playhead-clock.util';
import { ToastService } from '../shell/toast.service';

export type {
  LivePitchSnapshot,
  LiveRegisterSnapshot,
  MicCalibrationHint,
  MicCalibrationLiveTelemetry,
  MicCalibrationResult,
  MicCalibrationStage,
  MicCaptureMode,
  MicDeviceOption,
  MicFeedbackAlert,
  MicInputChannelMode,
  MicMonitorInsertBus,
  MicPermissionState,
  MicPitchSample,
  MicSensitivity,
  VocalRegisterEstimate,
};
export { hzToFractionalMidi, midiToNoteName };

const UI_TELEMETRY_INTERVAL_MS = 90;
const PITCH_SAMPLE_BUFFER_CAPACITY = 384;
const PITCH_SAMPLE_MAX_AGE_MS = 2500;
const WORKLET_WINDOW_LATENCY_MS = 17;
const LN10_OVER_20 = Math.LN10 / 20;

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

/** Two-pass edge-clamped boxcar smoother matching Python `_smooth_envelope`. */
function smoothLogEnvelope(src: Float64Array, win: number): Float64Array {
  const n = src.length;
  if (win <= 1 || n < 3) return src;
  const half = win >> 1;
  const pass1 = new Float64Array(n);
  const pass2 = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = -half; k <= half; k++) {
      const idx = i + k < 0 ? 0 : i + k >= n ? n - 1 : i + k;
      sum += src[idx];
    }
    pass1[i] = sum / win;
  }
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = -half; k <= half; k++) {
      const idx = i + k < 0 ? 0 : i + k >= n ? n - 1 : i + k;
      sum += pass1[idx];
    }
    pass2[i] = sum / win;
  }
  return pass2;
}

/** Sub-bin parabolic formant peak finder matching Python `_find_band_peak_hz`. */
function findBandFormantPeakHz(
  envFlat: Float64Array,
  freqs: Float64Array,
  fLo: number,
  fHi: number,
  minFreqHz = 0,
): number | null {
  const lo = Math.max(fLo, minFreqHz);
  const n = envFlat.length;
  if (lo >= fHi || n < 3) return null;

  let bestIdx = -1;
  let bestVal = 0;
  for (let i = 1; i < n - 1; i++) {
    const f = freqs[i];
    if (f < lo) continue;
    if (f > fHi) break;
    const v = envFlat[i];
    if (v > bestVal && v >= envFlat[i - 1] && v >= envFlat[i + 1]) {
      bestVal = v;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return null;

  const y0 = envFlat[bestIdx - 1];
  const y1 = envFlat[bestIdx];
  const y2 = envFlat[bestIdx + 1];
  const denom = y0 - 2 * y1 + y2;
  let offset = Math.abs(denom) > 1e-9 ? (0.5 * (y0 - y2)) / denom : 0;
  offset = Math.max(-0.5, Math.min(0.5, offset));
  const df = freqs.length > 1 ? freqs[1] - freqs[0] : 0;
  return freqs[bestIdx] + offset * df;
}

@Injectable({ providedIn: 'root' })
export class MicPitchService {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly ngZone = inject(NgZone);
  readonly nativeMonitor = inject(NativeMicMonitorService);

  readonly supported = signal(
    typeof navigator !== 'undefined' &&
      typeof window !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia &&
      typeof AudioWorkletNode !== 'undefined',
  );

  readonly active = signal(false);
  readonly starting = signal(false);
  readonly muted = signal(false);
  readonly permissionState = signal<MicPermissionState>('unknown');
  readonly error = signal('');

  readonly devices = signal<MicDeviceOption[]>([]);
  readonly selectedDeviceId = signal(readStorage(MIC_DEVICE_KEY) ?? '');
  readonly sensitivity = signal<MicSensitivity>(readStoredSensitivity());
  readonly captureMode = signal<MicCaptureMode>(readStoredCaptureMode());
  readonly inputChannelMode = signal<MicInputChannelMode>(readStoredInputChannelMode());
  readonly echoCancellation = signal(readStorage(MIC_AEC_KEY) === 'true');

  readonly activeTrackLabel = signal('');
  readonly activeCaptureMeta = signal('');
  readonly trackChannelCount = signal(1);
  readonly estimatedWebAudioLatencyMs = signal<number | null>(null);

  readonly monitorEnabled = signal(readStorage(MIC_MONITOR_ENABLED_KEY) === 'true');
  readonly monitorVolume = signal(readStoredNumber(MIC_MONITOR_VOLUME_KEY, 1.0, 0, 1.5));
  readonly inputTrimDb = signal(readStoredNumber(MIC_INPUT_TRIM_DB_KEY, -8, -24, 12));
  readonly matchMixLoudness = signal(readStorage(MIC_MATCH_MIX_ENABLED_KEY) !== 'false');
  readonly feedbackGuardEnabled = signal(readStorage(MIC_FEEDBACK_GUARD_KEY) !== 'false');
  readonly feedbackAlert = signal<MicFeedbackAlert | null>(null);
  readonly noiseGateEnabled = signal(readStorage(MIC_GATE_ENABLED_KEY) === 'true');
  readonly gateThresholdDb = signal(readStoredNumber(MIC_GATE_THRESHOLD_KEY, -54, -68, -20));
  readonly pitchSyncOffsetMs = signal(
    Math.round(readStoredNumber(MIC_PITCH_SYNC_OFFSET_MS_KEY, 0, -120, 200) / 5) * 5,
  );
  readonly gateOpen = signal(true);

  readonly detectedInputChannels = computed(() =>
    Math.max(this.trackChannelCount(), this.nativeMonitor.inputChannels()),
  );

  readonly appliedMixMatchDb = computed(() =>
    this.matchMixLoudness() ? this.audioPlayer.playbackMixMatchDb() : 0,
  );

  readonly mixMatchReason = computed(() =>
    this.matchMixLoudness() ? this.audioPlayer.playbackMixMatchReason() : 'Fixed manual gain',
  );

  readonly activeMonitorEngine = computed<'native' | 'webaudio' | 'off'>(() => {
    if (!this.active() || !this.monitorEnabled() || this.muted()) return 'off';
    return this.nativeMonitor.running() ? 'native' : 'webaudio';
  });

  readonly activeLatencyBadge = computed(() => {
    if (!this.active() || !this.monitorEnabled() || this.muted()) return '';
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
  readonly calibrationTelemetry = signal<MicCalibrationLiveTelemetry>(emptyCalibrationTelemetry());
  /** When true (during modal Review A/B test), bypasses calibrated EQ & leveler cleanly. */
  readonly calibrationCompareDry = signal(false);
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
    // Reset native sequence tracking before starting a fresh WASAPI stream.
    this.lastNativeSeq = 0;
    this.nativeFrameClock.reset();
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
      this.ngZone.run(() => {
        this.calibrating.set(stage !== 'idle');
        this.calibrationStage.set(stage);
        this.calibrationMessage.set(message);
      });
    },
    onProgress: (progress) => {
      if (Math.abs(progress - this.calibrationProgress()) < 0.01 && progress < 1) return;
      this.ngZone.run(() => this.calibrationProgress.set(progress));
    },
    onLiveTelemetry: (telemetry) => {
      this.ngZone.run(() => this.calibrationTelemetry.set(telemetry));
    },
    onComplete: (result, message) => {
      this.ngZone.run(() => {
        this.calibrating.set(false);
        this.calibrationStage.set('idle');
        this.calibrationCompareDry.set(false);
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
        this.calibrationMessage.set(message);
      });
    },
    onAbort: (message) => {
      this.ngZone.run(() => {
        const wasCalibrating = this.calibrating();
        this.calibrating.set(false);
        this.calibrationStage.set('idle');
        this.calibrationCompareDry.set(false);
        this.calibrationMessage.set(message);
        if (wasCalibrating) {
          this.applyCalibrationChain();
        }
      });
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
  private fbAnalyser: AnalyserNode | null = null;
  private fbFreqBins: Float32Array<ArrayBuffer> | null = null;

  private inputTrimGain: GainNode | null = null;
  private webMonitorBranchConnected = false;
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
  private webAudioSeq = 0;
  private webAudioBypassedForNative = false;
  private lastNativeSeq = 0;
  private latestNativeCaptureLatencyMs: number | null = null;
  private unsubscribeNativePitch: (() => void) | null = null;
  private nativeSyncSeq = 0;
  private clipHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private pausedPlaybackForCal = false;

  private readonly pitchTelemetryOwners = signal<ReadonlySet<string>>(new Set());
  private readonly webAudioAnalysisHolders = signal(0);
  private readonly singerRangeMinMidiSig = signal<number | null>(null);
  private readonly singerRangeMaxMidiSig = signal<number | null>(null);

  readonly pitchTelemetryNeeded = computed(() => this.pitchTelemetryOwners().size > 0);
  readonly webAudioAnalysisRequired = computed(
    () => this.calibrating() || this.webAudioAnalysisHolders() > 0,
  );
  readonly useNativePitchTelemetry = computed(
    () =>
      this.active() &&
      this.nativeMonitor.running() &&
      this.pitchTelemetryNeeded() &&
      !this.webAudioAnalysisRequired(),
  );
  readonly activePitchSource = computed<'native' | 'worklet' | 'off'>(() => {
    if (!this.active() || this.muted()) return 'off';
    if (this.useNativePitchTelemetry()) return 'native';
    return 'worklet';
  });

  private noiseFloorDb = -62;
  private voicedStartPerfMs: number | null = null;
  private lastVoicedPerfMs = 0;
  private lastGateAbovePerfMs = 0;
  private gateIsCurrentlyOpen = true;
  private smoothedLevel = 0;
  private readonly pitchTracker = new LivePitchTracker();
  private readonly nativeFrameClock = new NativeFrameClock();
  private readonly songClock = new MonotonicPlayheadClock();
  private singerRangeMinMidi: number | null = null;
  private singerRangeMaxMidi: number | null = null;
  private guideVocalGain = 0;
  private readonly pitchSampleBuffer = new PitchSampleRingBuffer(PITCH_SAMPLE_BUFFER_CAPACITY);
  private readonly pitchSampleListeners = new Set<(sample: MicPitchSample) => void>();
  private lastUiTelemetryPerfMs = 0;
  private isSingingState = false;
  private lastUiLevel = 0;
  private lastUiRmsDb = -96;
  private lastUiClarity = 0;
  private lastUiNote: string | null = null;
  private lastUiHz: number | null = null;
  private lastUiMidi: number | null = null;
  private latestSnapshot: LivePitchSnapshot = {
    perfMs: 0,
    capturedPerfMs: 0,
    rmsDb: -96,
    level: 0,
    hz: null,
    midi: null,
    clarity: 0,
    hnrDb: 0,
    vocalBandRatio: 0,
    bleedRejected: false,
    isSinging: false,
  };

  private readonly onDeviceChange = (): void => {
    void this.refreshDevices();
  };

  constructor() {
    this.syncProfileForCurrentSetup(false);

    this.nativeMonitor.disconnected
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((st) => {
        if (!this.active()) return;
        this.feedbackGuard.reset();
        this.lastNativeSeq = 0;
        this.nativeFrameClock.reset();
        this.pitchTracker.reset();
        this.latestNativeCaptureLatencyMs = null;
        this.monitorEnabled.set(false);
        writeStorage(MIC_MONITOR_ENABLED_KEY, 'false');
        this.syncWebMonitorBranch();
        this.applyMonitorGain();
        this.toast.notify({
          slotKey: 'mic-device-lost',
          kind: 'error',
          icon: 'mic-off',
          eyebrow: 'Audio device',
          message: st.error || 'Audio device disconnected',
          detail: 'Live monitor turned off automatically.',
          durationMs: 7000,
        });
        void this.refreshDevices();
      });

    this.ngZone.runOutsideAngular(() => {
      this.unsubscribeNativePitch = this.nativeMonitor.onPitchFrame((frame) => {
        this.handleNativePitchFrame(frame);
      });
    });

    effect(() => {
      const useNative = this.useNativePitchTelemetry();
      const minMidi = this.singerRangeMinMidiSig();
      const maxMidi = this.singerRangeMaxMidiSig();
      untracked(() => {
        void this.nativeMonitor.setPitchTelemetry(useNative, minMidi, maxMidi);
      });
    });

    effect(() => {
      const isMicOn = this.active();
      const useNative = this.useNativePitchTelemetry();
      untracked(() => {
        if (useNative) {
          this.resetPitchTrackingState();
          this.pauseWebAudioCaptureForNative();
        } else if (isMicOn) {
          this.resetPitchTrackingState();
          this.latestNativeCaptureLatencyMs = null;
          if (!this.context && this.webAudioBypassedForNative) {
            this.webAudioBypassedForNative = false;
            void this.resumeWebAudioCapture();
          }
        }
      });
    });

    effect(() => {
      const matchDb = this.appliedMixMatchDb();
      const isMicOn = this.active();
      untracked(() => {
        if (isMicOn) {
          this.applyMixMatchGain(matchDb);
        }
      });
    });

    effect(() => {
      const sinkId = this.audioPlayer.outputDeviceId();
      untracked(() => {
        this.setOutputDevice(sinkId);
      });
    });

    effect(() => {
      const isMicOn = this.active();
      const monOn = this.monitorEnabled();
      const canNative = this.nativeMonitor.canUseNative();
      const inLabel = this.activeTrackLabel();
      const inId = this.selectedDeviceId();
      const outId = this.audioPlayer.outputDeviceId();
      const mode = this.captureMode();
      const excl = this.nativeMonitor.exclusiveCapture?.() ?? false;

      untracked(() => {
        void this.syncNativeMonitorLifecycle(isMicOn, monOn, canNative, inLabel, inId, outId, mode, excl);
      });
    });

    effect(() => {
      this.nativeMonitor.running();
      this.monitorEnabled();
      this.muted();
      untracked(() => {
        this.syncWebMonitorBranch();
        this.applyMonitorGain();
      });
    });

    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      this.ngZone.runOutsideAngular(() => {
        navigator.mediaDevices.addEventListener('devicechange', this.onDeviceChange);
      });
    }
    this.destroyRef.onDestroy(() => {
      this.unsubscribeNativePitch?.();
      this.unsubscribeNativePitch = null;
      if (typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
        navigator.mediaDevices.removeEventListener('devicechange', this.onDeviceChange);
      }
      this.pausedPlaybackForCal = false;
      this.cancelCalibration();
      this.stop();
    });
  }

  setCalibrationCompareDry(dry: boolean): void {
    this.calibrationCompareDry.set(dry);
    this.applyCalibrationChain();
  }

  /** Called when the Calibration Modal closes to resume music if calibration paused it. */
  finishCalibrationSession(): void {
    this.calibrationCompareDry.set(false);
    if (this.calibrating()) {
      this.cancelCalibration();
    }
    this.applyCalibrationChain();
    this.resumePlaybackIfPausedForCal();
  }

  setMuted(muted: boolean): void {
    if (this.muted() === muted) return;
    if (muted) {
      if (this.nativeMonitor.running()) {
        this.nativeMonitor.hardMuteImmediate();
      }
      if (this.monitorGain && this.context) {
        const now = this.context.currentTime;
        this.monitorGain.gain.cancelScheduledValues(now);
        this.monitorGain.gain.setTargetAtTime(0, now, 0.008);
      }
      this.muted.set(true);
      this.resetPitchTrackingState();
      this.isSingingState = false;
      this.lastUiLevel = 0;
      this.lastUiRmsDb = -96;
      this.lastUiClarity = 0;
      this.lastUiNote = null;
      this.lastUiHz = null;
      this.lastUiMidi = null;
      this.isSinging.set(false);
      this.inputLevel.set(0);
      this.rmsDb.set(-96);
      this.detectedHz.set(null);
      this.detectedMidi.set(null);
      this.detectedNote.set(null);
      this.clarity.set(0);
      const nowPerf = performance.now();
      this.latestSnapshot = {
        perfMs: nowPerf,
        capturedPerfMs: nowPerf,
        rmsDb: -96,
        level: 0,
        hz: null,
        midi: null,
        clarity: 0,
        hnrDb: 0,
        vocalBandRatio: 0,
        bleedRejected: false,
        isSinging: false,
      };
    } else {
      this.muted.set(false);
      this.feedbackGuard.reset();
      this.syncWebMonitorBranch();
      this.applyMonitorGain();
    }
  }

  toggleMute(announce = true): void {
    if (!this.supported()) {
      if (announce) this.toast.error('Microphone input is not supported.');
      return;
    }
    if (!this.active()) {
      if (this.starting()) return;
      this.muted.set(false);
      void this.start().then((ok) => {
        if (ok && announce) {
          this.toast.toggle(
            'mic-mute',
            this.monitorEnabled() ? 'Mic on · Live monitor' : 'Microphone on',
            {
              icon: 'mic',
              accentColor: '#71cfa9',
            },
          );
        }
      });
      return;
    }

    const nextMuted = !this.muted();
    this.setMuted(nextMuted);
    if (announce) {
      this.toast.toggle('mic-mute', nextMuted ? 'Microphone muted' : 'Microphone unmuted', {
        icon: nextMuted ? 'mic-off' : 'mic',
        accentColor: nextMuted ? '#f27272' : '#71cfa9',
      });
    }
  }

  getLiveSnapshot(): LivePitchSnapshot {
    return this.latestSnapshot;
  }

  /** Pushed by MelodyGuideSynthService so speaker-bleed rejection scales with guide vocal gain. */
  setGuideVocalGain(gain: number): void {
    this.guideVocalGain = Number.isFinite(gain) ? clamp(gain, 0, 1.5) : 0;
  }

  /** Registers/unregisters a consumer that needs live pitch telemetry frames. */
  setPitchTelemetryDemand(owner: string, needed: boolean): void {
    this.pitchTelemetryOwners.update((cur) => {
      const has = cur.has(owner);
      if (needed === has) return cur;
      const next = new Set(cur);
      if (needed) next.add(owner);
      else next.delete(owner);
      return next;
    });
  }

  /**
   * Acquires a ref-counted hold on the Web Audio `AnalyserNode` graph (for F1-F3 formant
   * profiling, register estimation, or calibration), seamlessly resuming Web Audio capture
   * while native telemetry stays paused.
   */
  acquireWebAudioAnalysis(): () => void {
    let released = false;
    this.webAudioAnalysisHolders.update((n) => n + 1);
    return () => {
      if (released) return;
      released = true;
      this.webAudioAnalysisHolders.update((n) => Math.max(0, n - 1));
    };
  }

  /** Clears transient pitch continuity and history buffers (track switch, mute, source handoff). */
  resetPitchTrackingState(): void {
    this.voicedStartPerfMs = null;
    this.lastVoicedPerfMs = 0;
    this.lastNativeSeq = 0;
    this.nativeFrameClock.reset();
    this.pitchTracker.reset();
    this.songClock.reset();
    this.pitchSampleBuffer.clear();
  }

  /** Pushed by PitchGuideService with the active singer's calibrated vocal range (soft octave prior). */
  setSingerRangePrior(minMidi: number | null, maxMidi: number | null): void {
    const normMin = typeof minMidi === 'number' && Number.isFinite(minMidi) ? minMidi : null;
    const normMax = typeof maxMidi === 'number' && Number.isFinite(maxMidi) ? maxMidi : null;
    this.singerRangeMinMidi = normMin;
    this.singerRangeMaxMidi = normMax;
    this.singerRangeMinMidiSig.set(normMin);
    this.singerRangeMaxMidiSig.set(normMax);
  }

  /** Returns calibrated/live mic capture latency (ms) used to align pitch timestamps backward. */
  getMonitoringInputLatencyMs(): number {
    if (this.useNativePitchTelemetry() && this.latestNativeCaptureLatencyMs !== null) {
      return Math.round(clamp(this.latestNativeCaptureLatencyMs, 10, 180));
    }
    let hwMs = 0;
    if (this.nativeMonitor.running()) {
      const rt = this.nativeMonitor.status()?.estimatedRoundtripMs ?? 0;
      hwMs = rt > 0 ? rt * 0.55 : 12;
    } else if (this.context) {
      const baseSec = Number.isFinite(this.context.baseLatency) ? this.context.baseLatency : 0;
      hwMs = baseSec * 1000;
    } else {
      const saved = this.lastCalibration()?.measuredLatencyMs;
      if (typeof saved === 'number' && Number.isFinite(saved) && saved > 0) {
        return clamp(saved, 15, 180);
      }
    }
    return clamp(Math.round(WORKLET_WINDOW_LATENCY_MS + hwMs), 15, 180);
  }

  /** Latency-compensated pitch history ring buffer for zero-CD canvas rendering. */
  getRecentPitchSamples(sincePerfMs?: number): readonly MicPitchSample[] {
    return this.pitchSampleBuffer.getRecentSince(sincePerfMs);
  }

  /** Copies samples captured at or after `sincePerfMs` into caller-owned `out` with zero allocations. */
  copyRecentPitchSamples(sincePerfMs: number, out: MicPitchSample[]): number {
    return this.pitchSampleBuffer.copyRecentSince(sincePerfMs, out);
  }

  getLatestPitchSample(): MicPitchSample | null {
    return this.pitchSampleBuffer.getLatest();
  }

  /** Subscribes to latency-compensated, bleed-gated mic frames outside Angular's zone. */
  onPitchSample(listener: (sample: MicPitchSample) => void): () => void {
    this.pitchSampleListeners.add(listener);
    return () => {
      this.pitchSampleListeners.delete(listener);
    };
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

  /**
   * Measures the singer's real F1–F3 vocal-tract formant equivalent in Hz (900–2400 Hz)
   * using pitch-adaptive log-spectrum liftering + linear spectral tilt subtraction (eliminating
   * microphone tonal tilt and closed-mouth humming). Matches Python `estimate_vocal_formant_hz()` 1:1.
   */
  getLiveFormantHz(): number | null {
    const f0 = this.latestSnapshot.hz;
    if (!f0 || !this.context || !this.calAnalyser || !this.calFreqBins) return null;
    if (f0 < 55 || f0 > 1100) return null;

    this.calAnalyser.getFloatFrequencyData(this.calFreqBins);
    const nyquist = this.context.sampleRate / 2;
    const binCount = this.calFreqBins.length;
    if (binCount < 32 || nyquist <= 3800) return null;

    const df = nyquist / binCount;
    const iStart = Math.max(1, Math.floor(200 / df));
    const iEnd = Math.min(binCount - 1, Math.ceil(3800 / df));
    const n = iEnd - iStart + 1;
    if (n < 16) return null;

    const freqs = new Float64Array(n);
    const logBand = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const bin = iStart + i;
      freqs[i] = bin * df;
      const rawDb = this.calFreqBins[bin];
      const clampedDb = Number.isFinite(rawDb) ? Math.max(-110, rawDb) : -110;
      logBand[i] = clampedDb * LN10_OVER_20;
    }

    // Pitch-adaptive moving-average smoothing erases harmonic comb peaks at F0, 2*F0, 3*F0...
    const smoothHz = Math.max(1.35 * f0, 210);
    const winBins = Math.max(3, Math.round(smoothHz / df) | 1);
    const env = smoothLogEnvelope(logBand, winBins);

    // Reject closed-mouth hums / heavily muffled frames lacking upper formant energy
    let lowMax = -Infinity;
    let hiMax = -Infinity;
    let tiltCount = 0;
    let tiltXSum = 0;
    let tiltYSum = 0;

    for (let i = 0; i < n; i++) {
      const f = freqs[i];
      const v = env[i];
      if (f >= 200 && f <= 800 && v > lowMax) lowMax = v;
      if (f >= 900 && f <= 3400 && v > hiMax) hiMax = v;
      if (f >= 300 && f <= 3600) {
        tiltCount++;
        tiltXSum += f;
        tiltYSum += v;
      }
    }

    if (tiltCount < 6 || hiMax < lowMax - 2.6) return null;

    // Subtract linear spectral tilt across 300-3600 Hz to remove mic brightness / proximity bias
    const xMean = tiltXSum / tiltCount;
    const yMean = tiltYSum / tiltCount;
    let cov = 0;
    let varX = 0;
    for (let i = 0; i < n; i++) {
      const f = freqs[i];
      if (f < 300 || f > 3600) continue;
      const dx = f - xMean;
      cov += dx * (env[i] - yMean);
      varX += dx * dx;
    }
    const slope = cov / (varX + 1e-9);
    const intercept = yMean - slope * xMean;

    const envFlat = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      envFlat[i] = env[i] - (slope * freqs[i] + intercept);
    }

    const f1 = findBandFormantPeakHz(envFlat, freqs, Math.max(280, 1.15 * f0), 950);
    const f2 = findBandFormantPeakHz(envFlat, freqs, 900, 2450, f1 !== null ? f1 + 300 : 900);
    const f3 = findBandFormantPeakHz(envFlat, freqs, 2150, 3600, f2 !== null ? f2 + 450 : 2150);

    let vtlHz: number | null = null;
    if (f1 !== null && f2 !== null && f3 !== null) {
      vtlHz = (f1 * 2.85) ** 0.15 * f2 ** 0.45 * (f3 * 0.58) ** 0.4;
    } else if (f2 !== null && f3 !== null) {
      vtlHz = f2 ** 0.53 * (f3 * 0.58) ** 0.47;
    } else if (f1 !== null && f2 !== null) {
      vtlHz = (f1 * 2.85) ** 0.25 * f2 ** 0.75;
    }

    if (vtlHz === null || !Number.isFinite(vtlHz) || vtlHz < 900 || vtlHz > 2400) return null;
    return Math.round(vtlHz * 10) / 10;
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
      this.ngZone.run(() => this.devices.set([]));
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
      this.ngZone.run(() => this.devices.set(inputs));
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

  setInputChannelMode(mode: MicInputChannelMode): void {
    this.inputChannelMode.set(mode);
    writeStorage(MIC_INPUT_CHANNEL_MODE_KEY, mode);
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
    if (this.monitorEnabled()) return;
    this.echoCancellation.set(enabled);
    writeStorage(MIC_AEC_KEY, String(enabled));
    if (this.active()) {
      await this.start(true);
    }
  }

  async setMonitorEnabled(enabled: boolean): Promise<void> {
    if (enabled) {
      this.muted.set(false);
      this.feedbackAlert.set(null);
      this.toast.dismissSlot('mic-feedback');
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
    this.syncWebMonitorBranch();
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
      this.toast.dismissSlot('mic-feedback');
    }
  }

  dismissFeedbackAlert(): void {
    this.feedbackAlert.set(null);
    this.toast.dismissSlot('mic-feedback');
  }

  async resumeAfterFeedback(attenuateVolume = true): Promise<void> {
    if (attenuateVolume) {
      const lowered = Math.round(clamp(this.monitorVolume() * 0.78, 0.24, 1.5) * 50) / 50;
      this.setMonitorVolume(lowered);
    }
    this.feedbackAlert.set(null);
    this.toast.dismissSlot('mic-feedback');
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

  setPitchSyncOffsetMs(ms: number): void {
    const clamped = Number.isFinite(ms) ? Math.round(clamp(ms, -120, 200) / 5) * 5 : 0;
    this.pitchSyncOffsetMs.set(clamped);
    writeStorage(MIC_PITCH_SYNC_OFFSET_MS_KEY, String(clamped));
  }

  async startCalibration(): Promise<boolean> {
    if (this.calibrating()) {
      this.cancelCalibration();
      return false;
    }

    this.muted.set(false);
    this.calibrationCompareDry.set(false);
    if (!this.active()) {
      const ok = await this.start();
      if (!ok) return false;
    } else if (!this.context) {
      const ok = await this.ensureWebAudioGraph();
      if (!ok) return false;
    }

    if (this.audioPlayer.isPlaying()) {
      this.pausedPlaybackForCal = true;
      this.audioPlayer.pause();
    }

    this.feedbackGuard.reset();
    this.calibration.start({
      profileKey: this.activeProfileKey(),
      deviceLabel: this.activeDeviceLabel(),
      captureMode: this.captureMode(),
      estimatedLatencyMs: this.getMonitoringInputLatencyMs(),
    });

    this.applyCalibrationChain();
    if (this.noiseGateGain && this.context) {
      this.gateIsCurrentlyOpen = true;
      this.gateOpen.set(true);
      this.noiseGateGain.gain.setTargetAtTime(1, this.context.currentTime, 0.015);
    }
    return true;
  }

  cancelCalibration(message = ''): void {
    this.calibration.cancel(message);
  }

  resetCalibration(): void {
    this.cancelCalibration();
    this.calibrationCompareDry.set(false);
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
    this.webAudioSeq++;
    this.webAudioBypassedForNative = false;
    this.lastNativeSeq = 0;
    this.nativeFrameClock.reset();
    this.pitchTracker.reset();
    this.latestNativeCaptureLatencyMs = null;
    this.teardownGraph();
    this.starting.set(true);
    this.muted.set(false);
    this.error.set('');

    try {
      const deviceId = this.selectedDeviceId();
      const mode = this.captureMode();
      const audioConstraints: ExtendedAudioTrackConstraints = {
        echoCancellation: this.echoCancellation() && !this.monitorEnabled(),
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
            this.ngZone.run(() => this.stop());
          }
        },
        { once: true },
      );

      const resolvedSr = Math.round((settings?.sampleRate ?? context.sampleRate) / 100) / 10;
      const chCount = settings?.channelCount ?? 1;
      this.trackChannelCount.set(chCount);
      this.activeTrackLabel.set(audioTrack?.label?.trim() || '');
      this.activeCaptureMeta.set(`${resolvedSr} kHz · ${chCount} ch`);

      this.resetTelemetry();
      this.applyCalibrationChain();
      this.syncWebMonitorBranch();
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
    this.calibrationCompareDry.set(false);
    this.cancelCalibration();
    this.feedbackGuard.reset();
    this.startSeq++;
    this.webAudioSeq++;
    this.webAudioBypassedForNative = false;
    this.lastNativeSeq = 0;
    this.nativeFrameClock.reset();
    this.pitchTracker.reset();
    this.latestNativeCaptureLatencyMs = null;
    this.nativeSyncSeq++;
    void this.nativeMonitor.setPitchTelemetry(false, null, null);
    void this.nativeMonitor.stop();
    this.teardownGraph();
    this.starting.set(false);
    this.active.set(false);
    this.muted.set(false);
    this.trackChannelCount.set(1);
    this.activeTrackLabel.set('');
    this.activeCaptureMeta.set('');
    this.estimatedWebAudioLatencyMs.set(null);
    this.resetTelemetry();
    this.monitorGraphRevision.update((v) => v + 1);
  }

  private pauseWebAudioCaptureForNative(): void {
    this.webAudioSeq++;
    if (!this.context && !this.stream) return;
    this.teardownGraph();
    this.webAudioBypassedForNative = true;
    this.monitorGraphRevision.update((v) => v + 1);
  }

  private async resumeWebAudioCapture(): Promise<boolean> {
    if (!this.active() || this.context || this.useNativePitchTelemetry()) return false;
    return this.ensureWebAudioGraph();
  }

  private async ensureWebAudioGraph(): Promise<boolean> {
    if (this.context) return true;
    if (!this.supported()) return false;
    const seq = this.startSeq;
    const waSeq = ++this.webAudioSeq;
    this.webAudioBypassedForNative = false;

    try {
      const deviceId = this.selectedDeviceId();
      const mode = this.captureMode();
      const audioConstraints: ExtendedAudioTrackConstraints = {
        echoCancellation: this.echoCancellation() && !this.monitorEnabled(),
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
      }

      if (seq !== this.startSeq || waSeq !== this.webAudioSeq || this.useNativePitchTelemetry()) {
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
      if (seq !== this.startSeq || waSeq !== this.webAudioSeq || this.useNativePitchTelemetry()) {
        stream.getTracks().forEach((t) => t.stop());
        void context.close().catch(() => undefined);
        return false;
      }

      if (context.state === 'suspended') {
        await context.resume();
      }
      if (seq !== this.startSeq || waSeq !== this.webAudioSeq || this.useNativePitchTelemetry()) {
        stream.getTracks().forEach((t) => t.stop());
        void context.close().catch(() => undefined);
        return false;
      }

      this.buildAudioGraph(context, stream, seq);
      audioTrack?.addEventListener(
        'ended',
        () => {
          if (seq === this.startSeq && waSeq === this.webAudioSeq && this.active()) {
            this.ngZone.run(() => this.stop());
          }
        },
        { once: true },
      );

      this.applyCalibrationChain();
      this.syncWebMonitorBranch();
      this.applyMonitorGain();
      this.updateReportedLatency();
      this.monitorGraphRevision.update((v) => v + 1);
      return true;
    } catch {
      return false;
    }
  }

  private async syncNativeMonitorLifecycle(
    isMicOn: boolean,
    monOn: boolean,
    canNative: boolean,
    inLabel: string,
    inId: string,
    outId: string,
    mode: MicCaptureMode,
    exclusiveCapture = false,
  ): Promise<void> {
    const seq = ++this.nativeSyncSeq;
    if (!isMicOn || !monOn || !canNative) {
      if (this.nativeMonitor.running()) {
        await this.nativeMonitor.stop();
      }
      this.lastNativeSeq = 0;
      this.nativeFrameClock.reset();
      this.syncWebMonitorBranch();
      this.applyMonitorGain();
      return;
    }

    const inputHint =
      cleanEndpointHint(inLabel) ??
      cleanEndpointHint(this.devices().find((d) => d.deviceId === inId)?.label);
    const outputHint = await this.resolveOutputLabelHint(outId);
    if (seq !== this.nativeSyncSeq) return;

    // Release Chromium getUserMedia capture handle before opening Exclusive WASAPI capture.
    if (exclusiveCapture && this.context) {
      this.pauseWebAudioCaptureForNative();
    }

    // Reset native sequence tracking before starting a fresh WASAPI stream.
    this.lastNativeSeq = 0;
    this.nativeFrameClock.reset();
    const cal = this.lastCalibration();
    const bypass = this.calibrating() || this.calibrationCompareDry();
    const started = await this.nativeMonitor.start(inputHint, outputHint, mode, {
      ...defaultNativeMonitorParams(),
      monitorEnabled: !this.muted(),
      monitorVolume: this.monitorVolume(),
      inputTrimDb: this.inputTrimDb(),
      mixMatchDb: this.appliedMixMatchDb(),
      inputChannelMode: inputChannelModeToNative(this.inputChannelMode()),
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
    if (!started && this.webAudioBypassedForNative && !this.context) {
      this.webAudioBypassedForNative = false;
      void this.resumeWebAudioCapture();
    }
    this.syncWebMonitorBranch();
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

    const fbAnalyser = context.createAnalyser();
    fbAnalyser.fftSize = 4096;
    fbAnalyser.smoothingTimeConstant = 0.15;
    source.connect(fbAnalyser);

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

    const monitorGain = context.createGain();
    monitorGain.gain.value = 0;

    const monitorSoftClipper = context.createWaveShaper();
    monitorSoftClipper.curve = SOFT_CLIPPER_CURVE;
    monitorSoftClipper.oversample = 'none';

    inputTrimGain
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

    this.webMonitorBranchConnected = false;

    this.ngZone.runOutsideAngular(() => {
      worklet.port.onmessage = (event: MessageEvent<WorkletPitchMessage>) => {
        if (seq !== this.startSeq) return;
        this.handleWorkletFrame(event.data);
      };
    });

    this.stream = stream;
    this.context = context;
    this.sourceNode = source;
    this.calAnalyser = calAnalyser;
    this.calFreqBins = new Float32Array(calAnalyser.frequencyBinCount);
    this.calTimeBins = new Float32Array(calAnalyser.fftSize);
    this.fbAnalyser = fbAnalyser;
    this.fbFreqBins = new Float32Array(fbAnalyser.frequencyBinCount);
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

  private syncWebMonitorBranch(): void {
    if (!this.sourceNode || !this.inputTrimGain) return;
    const needWebBranch =
      this.monitorEnabled() &&
      !this.muted() &&
      !this.nativeMonitor.running() &&
      !this.nativeMonitor.canUseNative();
    if (needWebBranch === this.webMonitorBranchConnected) return;

    if (needWebBranch) {
      this.sourceNode.connect(this.inputTrimGain);
      this.webMonitorBranchConnected = true;
    } else {
      try {
        this.sourceNode.disconnect(this.inputTrimGain);
      } catch {
        // ignore
      }
      this.webMonitorBranchConnected = false;
    }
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
    const bypass = this.calibrating() || this.calibrationCompareDry();
    // Reset native sequence tracking before starting a fresh WASAPI stream.
    this.lastNativeSeq = 0;
    this.nativeFrameClock.reset();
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
    const target =
      this.monitorEnabled() &&
      !this.muted() &&
      !this.nativeMonitor.running() &&
      !this.nativeMonitor.canUseNative()
        ? this.monitorVolume()
        : 0;
    this.monitorGain.gain.setTargetAtTime(target, this.context.currentTime, 0.012);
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
      this.fbAnalyser,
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
    this.fbAnalyser = null;
    this.fbFreqBins = null;
    this.analysisHpFilter = null;
    this.analysisLpFilter = null;
    this.silentSink = null;
    this.inputTrimGain = null;
    this.webMonitorBranchConnected = false;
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
    this.pitchTracker.reset();
    this.nativeFrameClock.reset();
    this.songClock.reset();
    this.pitchSampleBuffer.clear();
    this.lastUiTelemetryPerfMs = 0;
    this.isSingingState = false;
    this.lastUiLevel = 0;
    this.lastUiRmsDb = -96;
    this.lastUiClarity = 0;
    this.lastUiNote = null;
    this.lastUiHz = null;
    this.lastUiMidi = null;
    this.gateOpen.set(startGateOpen);
    this.isClipping.set(false);
    this.inputLevel.set(0);
    this.rmsDb.set(-96);
    this.isSinging.set(false);
    this.detectedHz.set(null);
    this.detectedMidi.set(null);
    this.detectedNote.set(null);
    this.clarity.set(0);
    const nowPerf = performance.now();
    this.latestSnapshot = {
      perfMs: nowPerf,
      capturedPerfMs: nowPerf,
      rmsDb: -96,
      level: 0,
      hz: null,
      midi: null,
      clarity: 0,
      hnrDb: 0,
      vocalBandRatio: 0,
      bleedRejected: false,
      isSinging: false,
    };
  }

  private updateNoiseGate(db: number, frameVoiced: boolean, now: number): void {
    if (this.calibrating() || !this.noiseGateEnabled()) {
      if (!this.gateIsCurrentlyOpen) {
        this.gateIsCurrentlyOpen = true;
        if (this.noiseGateGain && this.context) {
          this.noiseGateGain.gain.setTargetAtTime(1, this.context.currentTime, 0.015);
        }
        this.ngZone.run(() => this.gateOpen.set(true));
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
      if (this.noiseGateGain && this.context) {
        const tc = nextOpen ? GATE_ATTACK_TC_S : GATE_RELEASE_TC_S;
        this.noiseGateGain.gain.setTargetAtTime(nextOpen ? 1 : 0, this.context.currentTime, tc);
      }
      this.ngZone.run(() => this.gateOpen.set(nextOpen));
    }
  }

  private tripFeedbackMute(frequencyHz: number, now: number): void {
    this.nativeMonitor.hardMuteImmediate();
    if (this.monitorGain && this.context) {
      const audioNow = this.context.currentTime;
      this.monitorGain.gain.cancelScheduledValues(audioNow);
      this.monitorGain.gain.setValueAtTime(0, audioNow);
    }

    this.feedbackGuard.reset();
    this.ngZone.run(() => {
      this.monitorEnabled.set(false);
      writeStorage(MIC_MONITOR_ENABLED_KEY, 'false');
      this.feedbackAlert.set({ frequencyHz, triggeredAtMs: now });
      this.toast.notify({
        slotKey: 'mic-feedback',
        kind: 'error',
        icon: 'volume-x',
        eyebrow: 'Feedback guard',
        message: `Live monitor muted (${formatFreqShort(frequencyHz)})`,
        detail: 'Move mic away from speakers or switch to headphones.',
        durationMs: 9000,
        actions: [
          {
            label: 'Resume −22%',
            variant: 'primary',
            dismissOnClick: true,
            onClick: () => void this.resumeAfterFeedback(true),
          },
        ],
      });
    });
  }

  private handleNativePitchFrame(frame: NativePitchTelemetryFrame): void {
    if (!this.active() || this.muted() || !this.useNativePitchTelemetry()) return;
    if (!frame) return;
    const seqAction = shouldAcceptNativeSeq(frame.seq, this.lastNativeSeq);
    if (seqAction === 'drop') return;
    if (seqAction === 'restart') {
      this.resetPitchTrackingState();
    }
    this.lastNativeSeq = frame.seq;
    const frameNow = this.nativeFrameClock.resolveFramePerfMs(frame.timestampMs, performance.now());

    const captureLatencyMs = Number.isFinite(frame.captureLatencyMs)
      ? clamp(frame.captureLatencyMs, 10, 180)
      : 32;
    this.latestNativeCaptureLatencyMs = captureLatencyMs;

    const rawDb = Number.isFinite(frame.rmsDb) ? clamp(frame.rmsDb, -96, 0) : -96;
    const rawPeak = Number.isFinite(frame.peak) ? frame.peak : 0;
    const hz = Number.isFinite(frame.f0Hz) ? frame.f0Hz : 0;
    const clarity = Number.isFinite(frame.clarity) ? clamp(frame.clarity, 0, 1) : 0;
    const hnrDb = Number.isFinite(frame.hnrDb) ? frame.hnrDb : 0;
    const vocalBandRatio = Number.isFinite(frame.vocalBandRatio)
      ? clamp(frame.vocalBandRatio, 0, 1)
      : 0;

    this.processPitchTelemetryFrame({
      now: frameNow,
      rawDb,
      workletDb: rawDb,
      rawPeak,
      voiced: Boolean(frame.voiced && hz > 0),
      hz,
      clarity,
      hnrDb,
      vocalBandRatio,
      inputLatencyMs: captureLatencyMs,
      fromNative: true,
    });
  }

  private handleWorkletFrame(frame: WorkletPitchMessage): void {
    if (this.muted() || this.useNativePitchTelemetry()) return;

    const now = performance.now();
    const workletDb = Number.isFinite(frame.rmsDb) ? clamp(frame.rmsDb, -96, 0) : -96;
    const monitorOn = this.monitorEnabled();
    const needsFullBand = this.calibration.isRunning || monitorOn;
    const fullBand = needsFullBand ? readFullBandStats(this.calAnalyser, this.calTimeBins) : null;
    const rawDb = fullBand ? fullBand.rmsDb : workletDb;
    const rawPeak = Math.max(
      Number.isFinite(frame.peak) ? frame.peak : 0,
      fullBand ? fullBand.peak : 0,
    );

    const postTrimDb = clamp(rawDb + this.inputTrimDb(), -96, 0);

    if (
      monitorOn &&
      this.feedbackGuardEnabled() &&
      !this.calibrating() &&
      this.fbAnalyser &&
      this.fbFreqBins &&
      this.context
    ) {
      const ringingHz = this.feedbackGuard.inspect({
        analyser: this.fbAnalyser,
        freqBins: this.fbFreqBins,
        sampleRate: this.context.sampleRate,
        rawDb,
        rawPeak,
        postTrimDb,
        detectedHz: frame.voiced && frame.hz > 0 ? frame.hz : null,
        pitchClarity: frame.clarity,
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

    let hnrDb = 0;
    let vocalBandRatio = 0;
    if (
      frame.voiced &&
      frame.hz > 0 &&
      !this.calibration.isRunning &&
      this.calAnalyser &&
      this.calFreqBins &&
      this.context
    ) {
      this.calAnalyser.getFloatFrequencyData(this.calFreqBins);
      const metrics = computeSpectralBleedMetrics(
        this.calFreqBins,
        this.context.sampleRate,
        this.calAnalyser.fftSize,
        frame.hz,
      );
      hnrDb = metrics.hnrDb;
      vocalBandRatio = metrics.vocalBandRatio;
    }

    this.processPitchTelemetryFrame({
      now,
      rawDb,
      workletDb,
      rawPeak,
      voiced: Boolean(frame.voiced && frame.hz > 0),
      hz: frame.hz,
      clarity: frame.clarity,
      hnrDb,
      vocalBandRatio,
      inputLatencyMs: this.getMonitoringInputLatencyMs(),
      fromNative: false,
    });
  }

  private processPitchTelemetryFrame(input: {
    now?: number;
    rawDb: number;
    workletDb: number;
    rawPeak: number;
    voiced: boolean;
    hz: number;
    clarity: number;
    hnrDb: number;
    vocalBandRatio: number;
    inputLatencyMs: number;
    fromNative: boolean;
  }): void {
    const now = input.now ?? performance.now();
    const { rawDb, workletDb, rawPeak, voiced, hz, clarity, hnrDb, vocalBandRatio } = input;
    const preset = SENSITIVITY_PRESETS[this.sensitivity()];

    if (rawPeak >= 0.96) {
      if (!this.isClipping()) {
        this.ngZone.run(() => this.isClipping.set(true));
      }
      if (this.clipHoldTimer !== null) clearTimeout(this.clipHoldTimer);
      this.clipHoldTimer = setTimeout(() => {
        this.clipHoldTimer = null;
        if (this.isClipping()) {
          this.ngZone.run(() => this.isClipping.set(false));
        }
      }, 900);
    }

    const postTrimDb = clamp(rawDb + this.inputTrimDb(), -96, 0);
    const rawLevel = clamp((postTrimDb + 54) / 48, 0, 1);
    this.smoothedLevel =
      rawLevel > this.smoothedLevel
        ? this.smoothedLevel * 0.45 + rawLevel * 0.55
        : this.smoothedLevel * 0.8 + rawLevel * 0.2;

    const calibratedFloorDb = this.lastCalibration()?.noiseFloorDb ?? this.noiseFloorDb;
    const playbackGainScale =
      this.audioPlayer.getPlaybackBleedGainScale() + this.guideVocalGain * 0.45;
    let bleedRejected = false;
    let frameVoiced = false;

    if (voiced && hz > 0) {
      if (!input.fromNative && this.calibration.isRunning) {
        const calFloorThreshold = Math.max(
          preset.rmsDbThreshold,
          Math.min(-18, this.noiseFloorDb + preset.noiseMarginDb),
        );
        frameVoiced = workletDb >= calFloorThreshold && clarity >= preset.clarityThreshold;
      } else {
        const gate = evaluateBleedGate({
          workletDb,
          calibratedFloorDb: Math.max(this.noiseFloorDb, calibratedFloorDb - 4),
          clarity,
          hnrDb,
          vocalBandRatio,
          playbackGainScale,
          echoCancellation: this.echoCancellation(),
          monitoringHeadphones: this.monitorEnabled(),
          currentlyVoiced: this.lastVoicedPerfMs > 0 && now - this.lastVoicedPerfMs <= 140,
          sensitivity: this.sensitivity(),
          baseRmsThresholdDb: preset.rmsDbThreshold,
          baseNoiseMarginDb: preset.noiseMarginDb,
          baseClarityThreshold: preset.clarityThreshold,
        });
        frameVoiced = gate.accepted;
        bleedRejected = gate.bleedRejected;
      }
    }

    this.updateNoiseGate(rawDb, frameVoiced, now);

    if (!frameVoiced && !bleedRejected && rawDb < -16) {
      const alpha = rawDb < this.noiseFloorDb ? 0.08 : 0.012;
      this.noiseFloorDb = this.noiseFloorDb * (1 - alpha) + rawDb * alpha;
    }

    let singingNow = this.isSingingState;
    if (frameVoiced) {
      this.lastVoicedPerfMs = now;
      if (this.voicedStartPerfMs === null) {
        this.voicedStartPerfMs = now;
      }
      if (!singingNow && now - this.voicedStartPerfMs >= preset.attackMs) {
        singingNow = true;
      }
    } else {
      if (now - this.lastVoicedPerfMs > 50) {
        this.voicedStartPerfMs = null;
      }
      if (singingNow && now - this.lastVoicedPerfMs >= preset.releaseMs) {
        singingNow = false;
      }
    }

    const tracked = this.pitchTracker.update(
      frameVoiced,
      hz,
      clarity,
      now,
      this.lastVoicedPerfMs,
    );
    const finalMidi = tracked.midi;
    const finalHz = tracked.hz;
    const finalNote = tracked.note;

    const inputLatencyMs = input.inputLatencyMs;
    const tempo = Math.max(0.5, this.audioPlayer.tempo());
    const playbackOutMs =
      typeof this.audioPlayer.getOutputLatencySeconds === 'function'
        ? this.audioPlayer.getOutputLatencySeconds() * 1000
        : this.audioPlayer.getStemOutputLatencySeconds() * 1000;
    const filterLagMs = this.pitchTracker.historyLength >= 3 ? 8 : 0;
    const manualOffsetMs = this.pitchSyncOffsetMs();
    const totalCompMs = inputLatencyMs + playbackOutMs + filterLagMs + manualOffsetMs;
    const capturedPerfMs = now - Math.max(0, inputLatencyMs + filterLagMs + manualOffsetMs);
    const liveSongMs = this.songClock.sample({
      playing: this.audioPlayer.isPlaying(),
      rawSongMs: Math.max(0, this.audioPlayer.getLiveCurrentTime() * 1000),
      perfMs: now,
      audioCtxSec:
        typeof this.audioPlayer.getAudioContextTimeSeconds === 'function'
          ? this.audioPlayer.getAudioContextTimeSeconds()
          : null,
      tempo,
    });
    const songTimeMs = Math.max(0, liveSongMs - totalCompMs * tempo);

    const sample: MicPitchSample = {
      capturedPerfMs,
      songTimeMs,
      midi: finalMidi,
      hz: finalHz,
      clarity,
      rmsDb: postTrimDb,
      isSinging: singingNow,
      voiced: frameVoiced && finalMidi !== null,
      bleedRejected,
    };
    this.pitchSampleBuffer.push(sample);
    this.pitchSampleBuffer.pruneOlderThan(capturedPerfMs - PITCH_SAMPLE_MAX_AGE_MS);
    if (this.pitchSampleListeners.size > 0) {
      for (const listener of this.pitchSampleListeners) {
        listener(sample);
      }
    }

    const snap = this.latestSnapshot;
    snap.perfMs = now;
    snap.capturedPerfMs = capturedPerfMs;
    snap.rmsDb = postTrimDb;
    snap.level = this.smoothedLevel;
    snap.hz = finalHz;
    snap.midi = finalMidi;
    snap.clarity = clarity;
    snap.hnrDb = hnrDb;
    snap.vocalBandRatio = vocalBandRatio;
    snap.bleedRejected = bleedRejected;
    snap.isSinging = singingNow;

    const singingChanged = singingNow !== this.isSingingState;
    this.isSingingState = singingNow;
    const uiDue = singingChanged || now - this.lastUiTelemetryPerfMs >= UI_TELEMETRY_INTERVAL_MS;
    if (!uiDue) return;

    this.lastUiTelemetryPerfMs = now;
    const nextLevel = this.smoothedLevel < 0.01 ? 0 : this.smoothedLevel;
    const levelChanged =
      Math.abs(nextLevel - this.lastUiLevel) >= 0.02 ||
      (nextLevel === 0 && this.lastUiLevel !== 0);
    const nextRmsDb = Math.round(postTrimDb);
    const rmsChanged = nextRmsDb !== this.lastUiRmsDb;
    const noteChanged = finalNote !== this.lastUiNote;
    const nextHz = finalHz !== null ? Math.round(finalHz * 2) / 2 : null;
    const hzChanged = nextHz !== this.lastUiHz;
    const nextMidi = finalMidi !== null ? Math.round(finalMidi * 20) / 20 : null;
    const midiChanged = nextMidi !== this.lastUiMidi;
    const clarityChanged = Math.abs(clarity - this.lastUiClarity) >= 0.04;

    if (
      !singingChanged &&
      !levelChanged &&
      !rmsChanged &&
      !noteChanged &&
      !hzChanged &&
      !midiChanged &&
      !clarityChanged
    ) {
      return;
    }

    if (levelChanged) this.lastUiLevel = nextLevel;
    if (rmsChanged) this.lastUiRmsDb = nextRmsDb;
    if (clarityChanged) this.lastUiClarity = clarity;
    if (noteChanged) this.lastUiNote = finalNote;
    if (hzChanged) this.lastUiHz = nextHz;
    if (midiChanged) this.lastUiMidi = nextMidi;

    this.ngZone.run(() => {
      if (singingChanged) this.isSinging.set(singingNow);
      if (levelChanged) this.inputLevel.set(nextLevel);
      if (rmsChanged) this.rmsDb.set(nextRmsDb);
      if (clarityChanged) this.clarity.set(clarity);
      if (noteChanged) this.detectedNote.set(finalNote);
      if (hzChanged) this.detectedHz.set(nextHz);
      if (midiChanged) this.detectedMidi.set(nextMidi);
    });
  }
}