import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  LucideCircleAlert,
  LucideHeadphones,
  LucideMic,
  LucideMicOff,
  LucideRefreshCw,
  LucideRotateCcw,
  LucideVolume2,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';

import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { Select } from '../../../../shared/components/select/select';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import {
  MicCaptureMode,
  MicPitchService,
} from '../../../../shared/services/mic-pitch.service';

interface DeviceChoice {
  id: string;
  label: string;
}

const OUTPUT_DEVICE_KEY = 'kanta.audioOutputDeviceId';
const LEGACY_MIC_DEVICE_KEY = 'kanta.microphoneDeviceId';

const CAPTURE_MODE_OPTIONS: readonly { id: MicCaptureMode; label: string; tip: string }[] = [
  {
    id: 'studio',
    label: 'Studio',
    tip: 'Zero browser DSP (cleanest sound; uses Windows Voice Clarity in Tauri or when raw capture is disabled)',
  },
  {
    id: 'os-voice',
    label: 'OS Voice',
    tip: 'Requests system voice isolation without browser WebRTC noise suppression or AGC',
  },
  {
    id: 'denoise',
    label: 'Denoise',
    tip: 'Enables browser noise suppression for noisy rooms while keeping AGC off for vocal dynamics',
  },
];

const CAPTURE_MODE_LABELS: Record<MicCaptureMode, string> = {
  studio: 'Studio',
  'os-voice': 'OS Voice',
  denoise: 'Denoise',
};

@Component({
  selector: 'app-settings-audio-device-controls',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Select,
    InfoTip,
    Tooltip,
    LucideCircleAlert,
    LucideHeadphones,
    LucideMic,
    LucideMicOff,
    LucideRefreshCw,
    LucideRotateCcw,
    LucideVolume2,
    LucideVolumeX,
    LucideX,
  ],
  templateUrl: './audio-device-controls.html',
  styleUrl: './audio-device-controls.scss',
})
export class AudioDeviceControls implements OnInit, OnDestroy {
  readonly micPitch = inject(MicPitchService);
  private readonly player = inject(AudioPlayerService);

  readonly captureModes = CAPTURE_MODE_OPTIONS;
  readonly outputs = signal<DeviceChoice[]>([]);
  readonly inputs = signal<DeviceChoice[]>([]);
  readonly outputId = signal('');
  readonly outputRoutingAvailable = signal(false);
  readonly namesHidden = signal(false);
  readonly draggingSlider = signal<string | null>(null);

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

  readonly levelPercent = computed(() => Math.round(this.micPitch.inputLevel() * 100));
  readonly levelScale = computed(
    () => `scaleX(${Math.max(0, Math.min(1, this.micPitch.inputLevel())).toFixed(4)})`,
  );
  readonly peakTranslate = computed(
    () => `translate3d(${Math.max(0, Math.min(100, this.peakHold() * 100)).toFixed(2)}%, 0, 0)`,
  );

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

  readonly formattedMixMatchDb = computed(() => {
    const db = this.micPitch.appliedMixMatchDb();
    if (Math.abs(db) < 0.05) return '0 dB';
    return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
  });
  readonly hasActiveMixMatchOffset = computed(
    () => this.micPitch.matchMixLoudness() && Math.abs(this.micPitch.appliedMixMatchDb()) >= 0.1,
  );

  readonly calibrationPercent = computed(() =>
    Math.round(this.micPitch.calibrationProgress() * 100),
  );
  readonly calibrationStageLabel = computed(() => {
    const stage = this.micPitch.calibrationStage();
    if (stage === 'room') return 'Step 1/2 · Room';
    if (stage === 'waiting-voice') return 'Step 2/2 · Ready';
    if (stage === 'voice') return 'Step 2/2 · Voice';
    return '';
  });
  readonly calibrationStatusOutput = computed(() =>
    this.micPitch.calibrationStage() === 'waiting-voice'
      ? 'Waiting…'
      : `${this.calibrationPercent()}%`,
  );
  readonly calibrationButtonLabel = computed(() => {
    const stage = this.micPitch.calibrationStage();
    if (stage === 'room') return 'Cancel · Room';
    if (stage === 'waiting-voice') return 'Cancel · Speak';
    if (stage === 'voice') return `Cancel · ${this.calibrationPercent()}%`;
    return 'Calibrate mic';
  });

  readonly formattedFeedbackFreq = computed(() => {
    const alert = this.micPitch.feedbackAlert();
    if (!alert) return '';
    return alert.frequencyHz >= 1000
      ? `${(alert.frequencyHz / 1000).toFixed(1)} kHz`
      : `${alert.frequencyHz} Hz`;
  });

  /** Tracks whether Settings started the mic so leaving Settings only stops its own test session. */
  private startedMicInSettings = false;
  private peakDecayTimer: ReturnType<typeof setInterval> | null = null;
  private peakHoldUntilMs = 0;

  private readonly onDeviceChange = (): void => {
    void this.refreshDevices();
  };

  constructor() {
    effect(() => {
      const level = this.micPitch.inputLevel();
      const active = this.micPitch.active();
      untracked(() => {
        if (!active) {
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
  }

  ngOnInit(): void {
    const storedOutput = this.readStorage(OUTPUT_DEVICE_KEY);
    this.outputId.set(storedOutput);
    this.player.setOutputDevice(storedOutput);

    // One-time migration if a microphone was previously saved only under the legacy Settings key.
    if (!this.micPitch.selectedDeviceId()) {
      const legacyMic = this.readStorage(LEGACY_MIC_DEVICE_KEY);
      if (legacyMic) {
        void this.micPitch.setDevice(legacyMic);
      }
    }

    this.detectOutputRouting();
    void this.refreshDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', this.onDeviceChange);
  }

  ngOnDestroy(): void {
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDeviceChange);
    this.stopPeakDecay();
    if (this.micPitch.calibrating()) {
      this.micPitch.cancelCalibration();
    }
    if (this.startedMicInSettings && !this.micPitch.monitorEnabled()) {
      this.micPitch.stop();
    }
  }

  captureModeLabel(mode: MicCaptureMode): string {
    return CAPTURE_MODE_LABELS[mode] ?? mode;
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
      const clean = (label: string) => label.replace(/^(default|communications) - /i, '');

      this.namesHidden.set(devices.some((device) => device.kind !== 'videoinput' && !device.label));
      this.outputs.set(
        real('audiooutput').map((device, i) => ({
          id: device.deviceId,
          label: clean(device.label) || `Audio output ${i + 1}`,
        })),
      );
      this.inputs.set(
        real('audioinput').map((device, i) => ({
          id: device.deviceId,
          label: clean(device.label) || `Microphone ${i + 1}`,
        })),
      );

      if (this.outputId() && !this.outputs().some((device) => device.id === this.outputId())) {
        this.outputId.set('');
        this.player.setOutputDevice('');
        this.writeStorage(OUTPUT_DEVICE_KEY, '');
      }

      const selectedMic = this.micPitch.selectedDeviceId();
      if (selectedMic && !this.inputs().some((device) => device.id === selectedMic)) {
        this.writeStorage(LEGACY_MIC_DEVICE_KEY, '');
        void this.micPitch.setDevice('');
      }
      void this.micPitch.refreshDevices();
    } catch {
      // Device enumeration is optional in restricted webviews.
    }
  }

  changeOutput(id: string): void {
    this.outputId.set(id);
    this.writeStorage(OUTPUT_DEVICE_KEY, id);
    // MicPitchService observes AudioPlayerService.outputDeviceId() automatically.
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
      void this.refreshDevices();
    }
  }

  async toggleCalibration(): Promise<void> {
    const wasActive = this.micPitch.active();
    await this.micPitch.startCalibration();
    if (!wasActive && this.micPitch.active()) {
      this.startedMicInSettings = true;
      void this.refreshDevices();
    }
  }

  async revealDeviceNames(): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      stream.getTracks().forEach((track) => track.stop());
    } catch {
      // Permission denied: names remain generic.
    }
    await this.refreshDevices();
  }

  setCaptureMode(mode: MicCaptureMode): void {
    void this.micPitch.setCaptureMode(mode);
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

  private ensurePeakDecay(): void {
    if (this.peakDecayTimer !== null) return;
    this.peakDecayTimer = setInterval(() => {
      if (!this.micPitch.active()) {
        this.stopPeakDecay();
        this.peakHold.set(0);
        return;
      }
      if (performance.now() < this.peakHoldUntilMs) return;
      const cur = this.peakHold();
      const floor = this.micPitch.inputLevel();
      if (cur <= floor + 0.005) {
        this.peakHold.set(floor);
        if (floor <= 0.005) this.stopPeakDecay();
        return;
      }
      this.peakHold.set(Math.max(floor, cur - 0.025));
    }, 50);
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