import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import {
  LucideChevronDown,
  LucideHeadphones,
  LucideMic,
  LucideMicOff,
  LucideRotateCcw,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';

import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import { MelodyGuideSynthService } from '../../../../shared/services/melody-guide-synth.service';
import {
  MicCaptureMode,
  MicPitchService,
  MicSensitivity,
} from '../../../../shared/services/mic-pitch.service';
import {
  VoiceFxEngineService,
  VoiceFxId,
  VoiceFxLayerView,
} from '../../../../shared/services/voice-fx-engine.service';

const MIC_CAPTURE_MODES: readonly { id: MicCaptureMode; label: string; tip: string }[] = [
  {
    id: 'studio',
    label: 'Studio',
    tip: 'Zero browser DSP (cleanest sound; uses Windows Voice Clarity in Tauri or with WASAPIRawAudioCapture disabled)',
  },
  {
    id: 'os-voice',
    label: 'OS Voice',
    tip: 'Requests system voice isolation without browser WebRTC noise suppression or AGC',
  },
  {
    id: 'denoise',
    label: 'Denoise',
    tip: 'Enables browser noise suppression for noisy rooms (keeps AGC off for vocal punch)',
  },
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

@Component({
  selector: 'app-mic-voice-fx-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    Tooltip,
    LucideChevronDown,
    LucideHeadphones,
    LucideMic,
    LucideMicOff,
    LucideRotateCcw,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideVolumeX,
    LucideX,
  ],
  templateUrl: './mic-voice-fx-control.html',
  styleUrl: './mic-voice-fx-control.scss',
})
export class MicVoiceFxControl {
  readonly micPitch = inject(MicPitchService);
  readonly melodyGuide = inject(MelodyGuideSynthService);
  readonly voiceFx = inject(VoiceFxEngineService);
  readonly audioPlayer = inject(AudioPlayerService);

  private readonly ngZone = inject(NgZone);
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');

  readonly captureModes = MIC_CAPTURE_MODES;
  readonly micSensitivities = MIC_SENSITIVITY_OPTIONS;

  readonly micSettingsOpen = signal(false);
  readonly draggingSlider = signal<string | null>(null);
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);

  readonly activeCaptureModeIndex = computed(() => {
    const idx = MIC_CAPTURE_MODES.findIndex((opt) => opt.id === this.micPitch.captureMode());
    return idx >= 0 ? idx : 1;
  });

  readonly activeMicSensitivityIndex = computed(() => {
    const idx = MIC_SENSITIVITY_OPTIONS.findIndex(
      (opt) => opt.id === this.micPitch.sensitivity(),
    );
    return idx >= 0 ? idx : 1;
  });

  readonly monitorVolumePercent = computed(() => Math.round(this.micPitch.monitorVolume() * 100));
  readonly monitorVolumeRatio = computed(() =>
    Math.max(0, Math.min(1, this.micPitch.monitorVolume() / 1.5)),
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

  readonly calibrationStatusOutput = computed(() => {
    if (this.micPitch.calibrationStage() === 'waiting-voice') return 'Waiting…';
    return `${this.calibrationPercent()}%`;
  });

  readonly calibrationButtonLabel = computed(() => {
    const stage = this.micPitch.calibrationStage();
    if (stage === 'room') return 'Cancel · Room';
    if (stage === 'waiting-voice') return 'Cancel · Speak';
    if (stage === 'voice') return `Cancel · ${this.calibrationPercent()}%`;
    return 'Calibrate mic';
  });

  readonly vuStatusText = computed(() => {
    if (this.micPitch.feedbackAlert()) return 'Feedback muted';
    if (this.micPitch.calibrating()) {
      const stage = this.micPitch.calibrationStage();
      if (stage === 'room') return 'Measuring room';
      if (stage === 'waiting-voice') return 'Waiting for voice';
      return 'Sampling voice';
    }
    if (this.micPitch.isClipping()) return 'Clipping';
    if (this.micPitch.noiseGateEnabled()) {
      return this.micPitch.gateOpen() ? 'Gate open' : 'Gated';
    }
    return this.micPitch.activeCaptureMeta() || 'Ready';
  });

  readonly songProfileBadge = computed(() => {
    if (this.voiceFx.bypassedForCalibration()) return 'Bypassed';
    if (this.voiceFx.loadingProfile()) return 'Loading…';
    if (!this.voiceFx.hasSongProfile()) return 'Manual';
    return `${this.voiceFx.detectedEffectCount()} detected`;
  });

  readonly fxVisuallyBypassed = computed(
    () => !this.voiceFx.masterEnabled() || this.voiceFx.bypassedForCalibration(),
  );

  readonly triggerTooltip = computed(() => {
    const parts: string[] = ['Mic & Voice FX'];
    if (this.micPitch.feedbackAlert()) {
      parts.push(`Monitor auto-muted (feedback at ${this.formattedFeedbackFreq()})`);
      return parts.join(' · ');
    }
    if (this.micPitch.calibrating()) {
      parts.push('Calibrating (FX bypassed)');
      return parts.join(' · ');
    }
    if (this.micPitch.active()) {
      parts.push(this.micPitch.monitorEnabled() ? 'Monitor on' : 'Mic listening');
    } else {
      parts.push('Mic off');
    }
    if (this.voiceFx.masterEnabled()) {
      parts.push(`FX ${this.voiceFx.activeEffectCount()} on`);
    } else {
      parts.push('FX bypassed');
    }
    return parts.join(' · ');
  });

  constructor() {
    effect((onCleanup) => {
      this.micSettingsOpen();
      this.micPitch.active();
      this.micPitch.calibrating();
      this.micPitch.calibrationStage();
      this.micPitch.calibrationMessage();
      this.micPitch.lastCalibration();
      this.micPitch.feedbackAlert();
      this.micPitch.error();
      this.voiceFx.effects();

      const el = this.scrollHost()?.nativeElement;
      if (!el) {
        this.headerStuck.set(false);
        this.footerStuck.set(false);
        return;
      }

      const sync = (): void => this.updateStickyState(el);
      const observer =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => this.ngZone.run(sync))
          : null;

      this.ngZone.runOutsideAngular(() => {
        observer?.observe(el);
        for (const child of Array.from(el.children)) {
          observer?.observe(child);
        }
      });

      const frame = requestAnimationFrame(sync);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        observer?.disconnect();
      });
    });
  }

  onScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
  }

  onTriggerInteract(): void {
    void this.micPitch.refreshDevices();
    const el = this.scrollHost()?.nativeElement;
    if (el) {
      requestAnimationFrame(() => this.updateStickyState(el));
    }
  }

  captureModeLabel(mode: MicCaptureMode): string {
    return CAPTURE_MODE_LABELS[mode] ?? mode;
  }

  startDrag(id: string): void {
    this.draggingSlider.set(id);
  }

  endDrag(id: string): void {
    if (this.draggingSlider() === id) {
      this.draggingSlider.set(null);
    }
  }

  onMicPowerChange(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    if (checked) {
      void this.micPitch.start();
    } else {
      this.micPitch.stop();
    }
  }

  toggleMonitor(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    void this.micPitch.setMonitorEnabled(checked);
  }

  setMonitorVolume(event: Event): void {
    this.micPitch.setMonitorVolume(Number((event.target as HTMLInputElement).value));
  }

  setInputTrim(event: Event): void {
    this.micPitch.setInputTrimDb(Number((event.target as HTMLInputElement).value));
  }

  resetInputTrim(): void {
    this.draggingSlider.set(null);
    this.micPitch.resetCalibration();
  }

  toggleMatchMixLoudness(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.micPitch.setMatchMixLoudness(checked);
  }

  toggleFeedbackGuard(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.micPitch.setFeedbackGuardEnabled(checked);
  }

  resumeAfterFeedback(attenuate: boolean): void {
    void this.micPitch.resumeAfterFeedback(attenuate);
  }

  dismissFeedbackAlert(): void {
    this.micPitch.dismissFeedbackAlert();
  }

  toggleCalibration(): void {
    void this.micPitch.startCalibration();
  }

  toggleCalibrationEq(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.micPitch.setCalibrationEqEnabled(checked);
  }

  toggleCalibrationLeveler(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.micPitch.setCalibrationLevelerEnabled(checked);
  }

  setCaptureMode(mode: MicCaptureMode): void {
    void this.micPitch.setCaptureMode(mode);
  }

  toggleNoiseGate(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.micPitch.setNoiseGateEnabled(checked);
  }

  toggleMicSettings(): void {
    const next = !this.micSettingsOpen();
    this.micSettingsOpen.set(next);
    if (next) {
      void this.micPitch.refreshDevices();
    }
  }

  setMicDevice(event: Event): void {
    const id = (event.target as HTMLSelectElement).value;
    void this.micPitch.setDevice(id);
  }

  setGateThreshold(event: Event): void {
    this.micPitch.setGateThresholdDb(Number((event.target as HTMLInputElement).value));
  }

  toggleEchoCancellation(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    void this.micPitch.setEchoCancellation(checked);
  }

  setMicSensitivity(mode: MicSensitivity): void {
    this.micPitch.setSensitivity(mode);
  }

  setAutoResumeDelay(event: Event): void {
    this.melodyGuide.setAutoResumeDelaySec(Number((event.target as HTMLInputElement).value));
  }

  setAutoDuckFloor(event: Event): void {
    this.melodyGuide.setAutoDuckFloor(Number((event.target as HTMLInputElement).value));
  }

  toggleMasterFx(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.voiceFx.setMasterEnabled(checked);
  }

  toggleAutoFollow(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.voiceFx.setAutoFollowSong(checked);
  }

  toggleEffect(id: VoiceFxId): void {
    this.voiceFx.toggleEffect(id);
  }

  onEffectIntensityInput(fx: VoiceFxLayerView, event: Event): void {
    const val = Number((event.target as HTMLInputElement).value);
    this.voiceFx.setEffectIntensity(fx.id, val);
    if (!fx.enabled && val > 0.01) {
      this.voiceFx.setEffectEnabled(fx.id, true);
    }
  }

  effectLiveLevel(id: VoiceFxId): number {
    return this.voiceFx.liveLevels()[id] ?? 0;
  }

  effectLivePercent(id: VoiceFxId): number {
    return Math.round(this.effectLiveLevel(id) * 100);
  }

  effectOutputText(fx: VoiceFxLayerView): string {
    if (!fx.enabled) return 'Off';
    if (
      fx.isAutoFollowing &&
      !this.fxVisuallyBypassed() &&
      this.micPitch.active() &&
      this.audioPlayer.isPlaying() &&
      this.draggingSlider() !== `fx-${fx.id}`
    ) {
      return `${this.effectLivePercent(fx.id)}%`;
    }
    return `${Math.round(fx.intensity * 100)}%`;
  }

  isUndetectedInSong(fx: VoiceFxLayerView): boolean {
    return this.voiceFx.hasSongProfile() && fx.autoSupported && !fx.detected;
  }

  isMutedBadge(fx: VoiceFxLayerView): boolean {
    return !fx.autoSupported || this.isUndetectedInSong(fx);
  }

  effectTooltip(fx: VoiceFxLayerView): string {
    if (!fx.autoSupported) {
      return `${fx.tip} (Manual creative effect — toggle anytime.)`;
    }
    if (this.isUndetectedInSong(fx)) {
      return `${fx.tip} (Not detected on this song — click to enable manually.)`;
    }
    return fx.tip;
  }

  effectBadgeText(fx: VoiceFxLayerView): string | null {
    if (!fx.autoSupported) return 'Manual';
    if (!this.voiceFx.hasSongProfile()) return null;
    if (!fx.detected) return 'Not in song';
    if (fx.id === 'reverb') {
      const size = this.voiceFx.songFxSummary()?.reverb_size;
      return size ? `${size[0].toUpperCase()}${size.slice(1)} hall` : 'Detected';
    }
    if (fx.id === 'delay') {
      const sub = this.voiceFx.songFxSummary()?.delay_subdivision;
      return sub ? `${sub} sync` : 'Detected';
    }
    if (fx.id === 'harmony') {
      return this.voiceFx.songProfile()?.has_backing_stem ? '3-Stem' : 'Stereo';
    }
    if (fx.id === 'pan') {
      return 'Auto pan';
    }
    return 'In song';
  }

  private updateStickyState(el: HTMLElement): void {
    const canScroll = el.scrollHeight - el.clientHeight > 2;
    const topStuck = canScroll && el.scrollTop > 2;
    const bottomStuck = canScroll && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    if (this.headerStuck() !== topStuck) this.headerStuck.set(topStuck);
    if (this.footerStuck() !== bottomStuck) this.footerStuck.set(bottomStuck);
  }
}