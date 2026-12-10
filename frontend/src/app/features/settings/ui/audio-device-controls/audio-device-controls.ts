import {
  ChangeDetectionStrategy,
  Component,
  NgZone,
  OnDestroy,
  OnInit,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  LucideChevronDown,
  LucideCircleAlert,
  LucideHeadphones,
  LucideMic,
  LucideMicOff,
  LucideRefreshCw,
  LucideRotateCcw,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideVolume2,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';

import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { MicCalibrationModalService } from '../../../../shared/components/mic-calibration-modal/mic-calibration-modal';
import { Select } from '../../../../shared/components/select/select';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import { MelodyGuideSynthService } from '../../../../shared/services/melody-guide-synth.service';
import {
  MicCaptureMode,
  MicInputChannelMode,
  MicPitchService,
  MicSensitivity,
} from '../../../../shared/services/mic-pitch.service';
import { NativeAudioDeviceList } from '../../../../shared/services/native-mic-monitor.service';

interface DeviceChoice {
  id: string;
  label: string;
}

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

const OUTPUT_DEVICE_KEY = 'kanta.audioOutputDeviceId';
const LEGACY_MIC_DEVICE_KEY = 'kanta.microphoneDeviceId';

const CAPTURE_MODE_OPTIONS: readonly { id: MicCaptureMode; label: string; tip: string }[] = [
  {
    id: 'studio',
    label: 'Studio',
    tip: 'Raw low-latency capture with zero DSP (cleanest for USB interfaces & mixers)',
  },
  {
    id: 'os-voice',
    label: 'OS Voice',
    tip: 'Requests system voice isolation without aggressive voice-call gating or AGC',
  },
  {
    id: 'denoise',
    label: 'Denoise',
    tip: '48 kHz vocal denoiser (native nnnoiseless in WASAPI, or noise suppression in Web Audio) preserving sung pitch',
  },
];

const INPUT_CHANNEL_OPTIONS: readonly { id: MicInputChannelMode; label: string; tip: string }[] = [
  { id: 'sum', label: 'Auto Sum', tip: 'Mixes all input channels evenly (best for stereo mics)' },
  { id: 'left', label: 'Ch 1 (L)', tip: 'Uses Input 1 only (+6 dB cleaner on 2-channel USB interfaces)' },
  { id: 'right', label: 'Ch 2 (R)', tip: 'Uses Input 2 only (when mic is plugged into the right jack)' },
];

const MIC_SENSITIVITY_OPTIONS: readonly { id: MicSensitivity; label: string; tip: string }[] = [
  { id: 'sensitive', label: 'Sensitive', tip: 'Ducks quickly on quiet vocals (best for headphones)' },
  { id: 'balanced', label: 'Balanced', tip: 'Balanced vocal detection for speakers' },
  { id: 'strict', label: 'Strict', tip: 'Requires strong singing to reject loud speaker bleed' },
];

const CAPTURE_MODE_LABELS: Record<MicCaptureMode, string> = {
  studio: 'Studio',
  'os-voice': 'OS Voice',
  denoise: 'Denoise',
};

function getTauriInternals(): TauriInternals | null {
  if (typeof globalThis === 'undefined') return null;
  const raw = (globalThis as unknown as { __TAURI_INTERNALS__?: TauriInternals })
    .__TAURI_INTERNALS__;
  return raw && typeof raw.invoke === 'function' ? raw : null;
}

@Component({
  selector: 'app-settings-audio-device-controls',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Select,
    InfoTip,
    Tooltip,
    LucideChevronDown,
    LucideCircleAlert,
    LucideHeadphones,
    LucideMic,
    LucideMicOff,
    LucideRefreshCw,
    LucideRotateCcw,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideVolume2,
    LucideVolumeX,
    LucideX,
  ],
  templateUrl: './audio-device-controls.html',
  styleUrl: './audio-device-controls.scss',
})
export class AudioDeviceControls implements OnInit, OnDestroy {
  readonly micPitch = inject(MicPitchService);
  readonly melodyGuide = inject(MelodyGuideSynthService);
  private readonly calModal = inject(MicCalibrationModalService);
  private readonly player = inject(AudioPlayerService);
  private readonly ngZone = inject(NgZone);

  readonly captureModes = CAPTURE_MODE_OPTIONS;
  readonly inputChannelModes = INPUT_CHANNEL_OPTIONS;
  readonly micSensitivities = MIC_SENSITIVITY_OPTIONS;
  readonly isTauriDesktop = getTauriInternals() !== null;
  readonly outputs = signal<DeviceChoice[]>([]);
  readonly inputs = signal<DeviceChoice[]>([]);
  readonly outputId = signal('');
  readonly outputRoutingAvailable = signal(false);
  readonly namesHidden = signal(false);
  readonly revealingNames = signal(false);
  readonly permissionHint = signal('');
  readonly showWindowsPrivacyAction = signal(false);
  readonly draggingSlider = signal<string | null>(null);
  readonly autoDuckDrawerOpen = signal(false);

  /** Decaying peak-hold (0..1) for the live microphone level meter. */
  readonly peakHold = signal(0);

  readonly outputOptions = computed(() => [
    { value: '', label: 'System default' },
    ...this.outputs().map((d) => ({ value: d.id, label: d.label })),
  ]);

  readonly inputOptions = computed(() => [
    { value: '', label: 'System default' },
    ...this.inputs().map((d) => ({ value: d.id, label: d.label })),
  ]);

  readonly activeCaptureModeIndex = computed(() => {
    const idx = CAPTURE_MODE_OPTIONS.findIndex((opt) => opt.id === this.micPitch.captureMode());
    return idx >= 0 ? idx : 1;
  });

  readonly activeChannelModeIndex = computed(() => {
    const idx = INPUT_CHANNEL_OPTIONS.findIndex(
      (opt) => opt.id === this.micPitch.inputChannelMode(),
    );
    return idx >= 0 ? idx : 0;
  });

  readonly showChannelSelector = computed(
    () =>
      this.micPitch.nativeMonitor.supported() &&
      (this.micPitch.detectedInputChannels() > 1 || this.micPitch.inputChannelMode() !== 'sum'),
  );

  readonly activeSensitivityIndex = computed(() => {
    const idx = MIC_SENSITIVITY_OPTIONS.findIndex(
      (opt) => opt.id === this.micPitch.sensitivity(),
    );
    return idx >= 0 ? idx : 1;
  });

  readonly monitorEngineBadge = computed<{ label: string; isNative: boolean } | null>(() => {
    const liveBadge = this.micPitch.activeLatencyBadge();
    if (liveBadge) {
      return {
        label: liveBadge,
        isNative: this.micPitch.activeMonitorEngine() === 'native',
      };
    }
    if (this.micPitch.nativeMonitor.canUseNative()) {
      return { label: 'WASAPI ready', isNative: true };
    }
    return null;
  });

  readonly levelPercent = computed(() =>
    this.micPitch.muted() ? 0 : Math.round(this.micPitch.inputLevel() * 100),
  );
  readonly levelScale = computed(() => {
    const level = this.micPitch.muted() ? 0 : this.micPitch.inputLevel();
    return `scaleX(${Math.max(0, Math.min(1, level)).toFixed(4)})`;
  });
  readonly peakTranslate = computed(() => {
    const peak = this.micPitch.muted() ? 0 : this.peakHold();
    return `translate3d(${Math.max(0, Math.min(100, peak * 100)).toFixed(2)}%, 0, 0)`;
  });

  readonly inputTrimRatio = computed(() =>
    Math.max(0, Math.min(1, (this.micPitch.inputTrimDb() + 24) / 36)),
  );
  readonly formattedInputTrim = computed(() => {
    const db = this.micPitch.inputTrimDb();
    return `${db > 0 ? '+' : ''}${db} dB`;
  });
  readonly inputTrimModified = computed(
    () => this.micPitch.inputTrimDb() !== -8 || this.micPitch.lastCalibration() !== null,
  );

  readonly monitorVolumePercent = computed(() => Math.round(this.micPitch.monitorVolume() * 100));
  readonly monitorVolumeRatio = computed(() =>
    Math.max(0, Math.min(1, this.micPitch.monitorVolume() / 1.5)),
  );

  readonly gateRatio = computed(() =>
    Math.max(0, Math.min(1, (this.micPitch.gateThresholdDb() + 68) / 48)),
  );

  readonly holdDelayRatio = computed(() =>
    Math.max(0, Math.min(1, (this.melodyGuide.autoResumeDelaySec() - 0.5) / 4.5)),
  );
  readonly duckFloorPercent = computed(() => Math.round(this.melodyGuide.autoDuckFloor() * 100));
  readonly duckFloorRatio = computed(() =>
    Math.max(0, Math.min(1, this.melodyGuide.autoDuckFloor() / 0.4)),
  );

  readonly formattedMixMatchDb = computed(() => {
    const db = this.micPitch.appliedMixMatchDb();
    if (Math.abs(db) < 0.05) return '0 dB';
    return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
  });
  readonly hasActiveMixMatchOffset = computed(
    () => this.micPitch.matchMixLoudness() && Math.abs(this.micPitch.appliedMixMatchDb()) >= 0.1,
  );

  readonly formattedFeedbackFreq = computed(() => {
    const alert = this.micPitch.feedbackAlert();
    if (!alert) return '';
    return alert.frequencyHz >= 1000
      ? `${(alert.frequencyHz / 1000).toFixed(1)} kHz`
      : `${alert.frequencyHz} Hz`;
  });

  private startedMicInSettings = false;
  private peakDecayTimer: ReturnType<typeof setInterval> | null = null;
  private telemetryPollTimer: ReturnType<typeof setInterval> | null = null;
  private peakHoldUntilMs = 0;
  private micPermissionStatus: PermissionStatus | null = null;

  private readonly onDeviceChange = (): void => {
    void this.refreshDevices();
  };

  private readonly onMicPermissionChange = (): void => {
    void this.refreshDevices();
  };

  constructor() {
    effect(() => {
      const level = this.micPitch.muted() ? 0 : this.micPitch.inputLevel();
      const active = this.micPitch.active();
      untracked(() => {
        if (!active || this.micPitch.muted()) {
          this.stopPeakDecay();
          this.peakHold.set(0);
          return;
        }
        if (level >= this.peakHold()) {
          this.peakHold.set(level);
          this.peakHoldUntilMs = performance.now() + 750;
        }
        this.ensurePeakDecay();
      });
    });

    // Periodically refresh native WASAPI health stats (drift ppm / xruns) while Settings is open.
    effect(() => {
      const running = this.micPitch.nativeMonitor.running();
      untracked(() => {
        if (running) {
          this.startTelemetryPoll();
        } else {
          this.stopTelemetryPoll();
        }
      });
    });
  }

  ngOnInit(): void {
    const storedOutput = this.readStorage(OUTPUT_DEVICE_KEY);
    this.outputId.set(storedOutput);
    this.player.setOutputDevice(storedOutput);

    if (!this.micPitch.selectedDeviceId()) {
      const legacyMic = this.readStorage(LEGACY_MIC_DEVICE_KEY);
      if (legacyMic) {
        void this.micPitch.setDevice(legacyMic);
      }
    }

    this.detectOutputRouting();
    void this.refreshDevices();
    void this.watchMicPermission();
    this.ngZone.runOutsideAngular(() => {
      navigator.mediaDevices?.addEventListener?.('devicechange', this.onDeviceChange);
    });
  }

  ngOnDestroy(): void {
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDeviceChange);
    this.micPermissionStatus?.removeEventListener?.('change', this.onMicPermissionChange);
    this.micPermissionStatus = null;
    this.stopPeakDecay();
    this.stopTelemetryPoll();
    if (this.startedMicInSettings && !this.micPitch.monitorEnabled() && !this.calModal.isOpen()) {
      this.micPitch.stop();
    }
  }

  captureModeLabel(mode: MicCaptureMode): string {
    return CAPTURE_MODE_LABELS[mode] ?? mode;
  }

  openCalibrationModal(): void {
    this.calModal.open(false);
  }

  async refreshDevices(): Promise<void> {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const real = (kind: MediaDeviceKind) =>
        devices.filter(
          (device) =>
            device.kind === kind &&
            device.deviceId !== 'default' &&
            device.deviceId !== 'communications',
        );
      const clean = (label: string) => label.replace(/^(default|communications) - /i, '').trim();

      const rawOutputs = real('audiooutput');
      const rawInputs = real('audioinput');
      const anyUnlabeled =
        rawOutputs.some((d) => !d.label) ||
        rawInputs.some((d) => !d.label) ||
        devices.some((d) => d.kind !== 'videoinput' && !d.label);

      let nativeList: NativeAudioDeviceList | null = null;
      if (anyUnlabeled && this.isTauriDesktop) {
        nativeList = await this.micPitch.nativeMonitor.listDevices();
      }

      const mappedOutputs: DeviceChoice[] = rawOutputs.map((device, i) => {
        let label = clean(device.label);
        if (!label && nativeList && rawOutputs.length === 1 && nativeList.outputs.length === 1) {
          label = nativeList.outputs[0].label;
        }
        return { id: device.deviceId, label: label || `Audio output ${i + 1}` };
      });

      const mappedInputs: DeviceChoice[] = rawInputs.map((device, i) => {
        let label = clean(device.label);
        if (!label && nativeList && rawInputs.length === 1 && nativeList.inputs.length === 1) {
          label = nativeList.inputs[0].label;
        }
        return { id: device.deviceId, label: label || `Microphone ${i + 1}` };
      });

      const stillHidden =
        mappedOutputs.some((d) => /^Audio output \d+$/.test(d.label)) ||
        mappedInputs.some((d) => /^Microphone \d+$/.test(d.label));

      this.ngZone.run(() => {
        this.namesHidden.set(stillHidden);
        if (!stillHidden) {
          this.permissionHint.set('');
          this.showWindowsPrivacyAction.set(false);
        }
        this.outputs.set(mappedOutputs);
        this.inputs.set(mappedInputs);

        if (this.outputId() && !mappedOutputs.some((device) => device.id === this.outputId())) {
          this.outputId.set('');
          this.player.setOutputDevice('');
          this.writeStorage(OUTPUT_DEVICE_KEY, '');
        }

        const selectedMic = this.micPitch.selectedDeviceId();
        if (selectedMic && !mappedInputs.some((device) => device.id === selectedMic)) {
          this.writeStorage(LEGACY_MIC_DEVICE_KEY, '');
          void this.micPitch.setDevice('');
        }
      });
      void this.micPitch.refreshDevices();
    } catch {
      // Device enumeration is optional in restricted webviews.
    }
  }

  changeOutput(id: string): void {
    this.outputId.set(id);
    this.writeStorage(OUTPUT_DEVICE_KEY, id);
    this.player.setOutputDevice(id);
  }

  changeInput(id: string): void {
    this.writeStorage(LEGACY_MIC_DEVICE_KEY, id);
    void this.micPitch.setDevice(id);
  }

  async toggleMicTest(): Promise<void> {
    if (this.micPitch.active()) {
      this.startedMicInSettings = false;
      this.micPitch.stop();
      return;
    }
    const ok = await this.micPitch.start();
    if (ok) {
      this.startedMicInSettings = true;
      this.permissionHint.set('');
      this.showWindowsPrivacyAction.set(false);
      void this.refreshDevices();
    }
  }

  toggleMicMute(): void {
    this.micPitch.toggleMute(false);
  }

  async revealDeviceNames(): Promise<void> {
    if (this.revealingNames()) return;
    this.revealingNames.set(true);
    this.permissionHint.set('');
    this.showWindowsPrivacyAction.set(false);

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        this.permissionHint.set('Audio device permissions are unavailable in this runtime.');
        return;
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      stream.getTracks().forEach((track) => track.stop());
      await this.refreshDevices();

      if (this.namesHidden()) {
        this.permissionHint.set(
          'Permission granted, but the system did not expose device names yet. Try Refresh.',
        );
      }
    } catch (err) {
      const domErr = err as { name?: string; message?: string } | null;
      const errName = domErr?.name ?? '';

      if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        const mediaDevices = navigator.mediaDevices as MediaDevices & {
          selectAudioOutput?: () => Promise<MediaDeviceInfo>;
        };
        if (typeof mediaDevices.selectAudioOutput === 'function') {
          try {
            const chosen = await mediaDevices.selectAudioOutput();
            if (chosen?.deviceId) {
              this.changeOutput(chosen.deviceId);
            }
            await this.refreshDevices();
            return;
          } catch {
            // User dismissed or runtime declined speaker picker.
          }
        }
        this.permissionHint.set(
          'No microphone is connected. Windows/WebView2 requires a microphone permission grant to expose full speaker names.',
        );
      } else if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        const isWin = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
        this.showWindowsPrivacyAction.set(isWin && this.isTauriDesktop);
        this.permissionHint.set(
          isWin
            ? 'Microphone access is blocked. Enable “Microphone access” and “Let desktop apps access your microphone” in Windows Privacy settings, then click Refresh.'
            : 'Microphone permission was denied. Allow microphone access in browser or system settings, then click Refresh.',
        );
      } else if (errName === 'NotReadableError' || errName === 'AbortError') {
        this.permissionHint.set(
          'Your microphone is currently locked by another app (exclusive audio mode). Close the other app and try again.',
        );
      } else {
        this.permissionHint.set(
          domErr?.message || 'Could not request microphone permission to reveal device names.',
        );
      }
      await this.refreshDevices();
    } finally {
      this.revealingNames.set(false);
    }
  }

  async openWindowsMicSettings(): Promise<void> {
    const tauri = getTauriInternals();
    if (!tauri) return;
    try {
      await tauri.invoke('open_windows_mic_privacy_settings');
    } catch {
      this.permissionHint.set(
        'Open Windows Settings → Privacy & security → Microphone and enable desktop app access.',
      );
    }
  }

  setCaptureMode(mode: MicCaptureMode): void {
    void this.micPitch.setCaptureMode(mode);
  }

  setInputChannelMode(mode: MicInputChannelMode): void {
    this.micPitch.setInputChannelMode(mode);
  }

  setPreferNativeMonitor(enabled: boolean): void {
    this.micPitch.nativeMonitor.setPreferNative(enabled);
  }

  setSensitivity(mode: MicSensitivity): void {
    this.micPitch.setSensitivity(mode);
  }

  setAutoResumeDelay(event: Event): void {
    this.melodyGuide.setAutoResumeDelaySec(Number((event.target as HTMLInputElement).value));
  }

  setAutoDuckFloor(event: Event): void {
    this.melodyGuide.setAutoDuckFloor(Number((event.target as HTMLInputElement).value));
  }

  setInputTrim(event: Event): void {
    this.micPitch.setInputTrimDb(Number((event.target as HTMLInputElement).value));
  }

  resetCalibration(): void {
    this.draggingSlider.set(null);
    this.micPitch.resetCalibration();
  }

  setMonitorVolume(event: Event): void {
    this.micPitch.setMonitorVolume(Number((event.target as HTMLInputElement).value));
  }

  async setMonitor(enabled: boolean): Promise<void> {
    const wasActive = this.micPitch.active();
    await this.micPitch.setMonitorEnabled(enabled);
    if (enabled && !wasActive && this.micPitch.active()) {
      this.startedMicInSettings = false;
      void this.refreshDevices();
    }
  }

  setMatchMixLoudness(enabled: boolean): void {
    this.micPitch.setMatchMixLoudness(enabled);
  }

  setFeedbackGuard(enabled: boolean): void {
    this.micPitch.setFeedbackGuardEnabled(enabled);
  }

  setCalibrationEq(enabled: boolean): void {
    this.micPitch.setCalibrationEqEnabled(enabled);
  }

  setCalibrationLeveler(enabled: boolean): void {
    this.micPitch.setCalibrationLevelerEnabled(enabled);
  }

  setNoiseGate(enabled: boolean): void {
    this.micPitch.setNoiseGateEnabled(enabled);
  }

  setGateThreshold(event: Event): void {
    this.micPitch.setGateThresholdDb(Number((event.target as HTMLInputElement).value));
  }

  setEchoCancellation(enabled: boolean): void {
    if (this.micPitch.monitorEnabled()) return;
    void this.micPitch.setEchoCancellation(enabled);
  }

  resumeAfterFeedback(): void {
    void this.micPitch.resumeAfterFeedback(true);
  }

  dismissFeedbackAlert(): void {
    this.micPitch.dismissFeedbackAlert();
  }

  startDrag(id: string): void {
    this.draggingSlider.set(id);
  }

  endDrag(id: string): void {
    if (this.draggingSlider() === id) {
      this.draggingSlider.set(null);
    }
  }

  private startTelemetryPoll(): void {
    if (this.telemetryPollTimer !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.telemetryPollTimer = setInterval(() => {
        void this.micPitch.nativeMonitor.refreshStatus();
      }, 2500);
    });
  }

  private stopTelemetryPoll(): void {
    if (this.telemetryPollTimer !== null) {
      clearInterval(this.telemetryPollTimer);
      this.telemetryPollTimer = null;
    }
  }

  private async watchMicPermission(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) return;
    try {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      this.micPermissionStatus = status;
      this.ngZone.runOutsideAngular(() => {
        status.addEventListener('change', this.onMicPermissionChange);
      });
    } catch {
      // Permissions API for 'microphone' is optional across webviews.
    }
  }

  private ensurePeakDecay(): void {
    if (this.peakDecayTimer !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.peakDecayTimer = setInterval(() => {
        if (!this.micPitch.active() || this.micPitch.muted()) {
          this.stopPeakDecay();
          if (this.peakHold() !== 0) {
            this.ngZone.run(() => this.peakHold.set(0));
          }
          return;
        }
        if (performance.now() < this.peakHoldUntilMs) return;
        const cur = this.peakHold();
        const floor = this.micPitch.inputLevel();
        if (cur <= floor + 0.005) {
          if (cur !== floor) {
            this.ngZone.run(() => this.peakHold.set(floor));
          }
          if (floor <= 0.005) this.stopPeakDecay();
          return;
        }
        const next = Math.max(floor, cur - 0.025);
        this.ngZone.run(() => this.peakHold.set(next));
      }, 50);
    });
  }

  private stopPeakDecay(): void {
    if (this.peakDecayTimer !== null) {
      clearInterval(this.peakDecayTimer);
      this.peakDecayTimer = null;
    }
  }

  private detectOutputRouting(): void {
    const media =
      typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
    const context = typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype;
    this.outputRoutingAvailable.set(media || context);
  }

  private readStorage(key: string): string {
    try {
      return localStorage.getItem(key) ?? '';
    } catch {
      return '';
    }
  }

  private writeStorage(key: string, value: string): void {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {
      // Storage may be unavailable.
    }
  }
}