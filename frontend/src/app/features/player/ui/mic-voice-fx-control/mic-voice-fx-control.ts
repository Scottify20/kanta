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
  LucideHeadphones,
  LucideMic,
  LucideMicOff,
  LucideRefreshCw,
  LucideRotateCcw,
  LucideSparkles,
  LucideVolume2,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';

import { Dropdown, DropdownOption } from '../../../../shared/ui/dropdown/dropdown';
import { MicCalibrationModalService } from '../../../../shared/modals/mic-calibration-modal/mic-calibration-modal.service';
import { PopupPanel } from '../../../../shared/ui/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { AudioPlayerService } from '../../../../core/audio/audio-player.service';
import { MelodyGuideSynthService } from '../../../../core/audio/melody-guide-synth.service';
import {
  MicCaptureMode,
  MicInputChannelMode,
  MicPitchService,
  MicSensitivity,
} from '../../../../core/audio/mic-pitch.service';
import { ShortcutsService } from '../../../../core/shell/shortcuts.service';
import {
  VocalPocketPresetId,
  VocalPocketService,
} from '../../../../core/audio/vocal-pocket.service';
import {
  VoiceFxCategory,
  VoiceFxEngineService,
  VoiceFxId,
  VoiceFxLayerView,
  VoiceFxPresetId,
} from '../../../../core/audio/voice-fx-engine.service';

export type MicPopoverTab = 'mic' | 'effects' | 'setup';

const POPOVER_TABS: readonly { id: MicPopoverTab; label: string }[] = [
  { id: 'mic', label: 'Mic' },
  { id: 'effects', label: 'Effects' },
  { id: 'setup', label: 'Setup' },
];

const MIC_CAPTURE_MODES: readonly { id: MicCaptureMode; label: string; tip: string }[] = [
  {
    id: 'studio',
    label: 'Studio',
    tip: 'Raw low-latency capture with zero OS processing — cleanest for USB interfaces & mixers.',
  },
  {
    id: 'os-voice',
    label: 'OS Voice',
    tip: 'Uses default system mic cleanup without aggressive voice-call gating.',
  },
  {
    id: 'denoise',
    label: 'Denoise',
    tip: 'Built-in 48 kHz vocal denoiser with 80 Hz hum filter and singing-safe note preservation.',
  },
];

const INPUT_CHANNEL_MODES: readonly { id: MicInputChannelMode; label: string; tip: string }[] = [
  { id: 'sum', label: 'Auto Sum', tip: 'Mixes all input channels evenly' },
  { id: 'left', label: 'Ch 1 (L)', tip: 'Input 1 only (+6 dB cleaner on 2-channel USB interfaces)' },
  { id: 'right', label: 'Ch 2 (R)', tip: 'Input 2 only (when mic is plugged into the right jack)' },
];

const MIC_SENSITIVITY_OPTIONS: readonly { id: MicSensitivity; label: string; tip: string }[] = [
  { id: 'sensitive', label: 'Sensitive', tip: 'Ducks quickly on quiet vocals (best for headphones)' },
  { id: 'balanced', label: 'Balanced', tip: 'Balanced vocal detection for speakers' },
  { id: 'strict', label: 'Strict', tip: 'Requires strong singing to reject loud speaker bleed' },
];

const FX_GROUP_META: readonly { id: VoiceFxCategory; title: string }[] = [
  { id: 'core', title: 'Core polish' },
  { id: 'space', title: 'Space & doubling' },
  { id: 'creative', title: 'Creative' },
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
    Dropdown,
    PopupPanel,
    Tooltip,
    LucideHeadphones,
    LucideMic,
    LucideMicOff,
    LucideRefreshCw,
    LucideRotateCcw,
    LucideSparkles,
    LucideVolume2,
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
  readonly vocalPocket = inject(VocalPocketService);
  readonly audioPlayer = inject(AudioPlayerService);

  private readonly calModal = inject(MicCalibrationModalService);
  private readonly shortcuts = inject(ShortcutsService);
  private readonly ngZone = inject(NgZone);
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');

  readonly tabs = POPOVER_TABS;
  readonly captureModes = MIC_CAPTURE_MODES;
  readonly inputChannelModes = INPUT_CHANNEL_MODES;
  readonly micSensitivities = MIC_SENSITIVITY_OPTIONS;

  readonly activeTab = signal<MicPopoverTab>('mic');
  readonly draggingSlider = signal<string | null>(null);
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);

  readonly activeTabIndex = computed(() => {
    const idx = POPOVER_TABS.findIndex((t) => t.id === this.activeTab());
    return idx >= 0 ? idx : 0;
  });

  readonly micMuteShortcutLabel = computed(() => this.shortcuts.labelFor('mic-mute'));

  readonly deviceOptions = computed<readonly DropdownOption<string>[]>(() => [
    { value: '', label: 'System default' },
    ...this.micPitch.devices().map((dev) => ({
      value: dev.deviceId,
      label: dev.label,
    })),
  ]);

  readonly activeCaptureModeIndex = computed(() => {
    const idx = MIC_CAPTURE_MODES.findIndex((opt) => opt.id === this.micPitch.captureMode());
    return idx >= 0 ? idx : 1;
  });

  readonly activeCaptureModeDescription = computed(() => {
    const mode = this.micPitch.captureMode();
    return MIC_CAPTURE_MODES.find((opt) => opt.id === mode)?.tip ?? '';
  });

  readonly activeChannelModeIndex = computed(() => {
    const idx = INPUT_CHANNEL_MODES.findIndex(
      (opt) => opt.id === this.micPitch.inputChannelMode(),
    );
    return idx >= 0 ? idx : 0;
  });

  readonly showChannelSelector = computed(
    () =>
      this.micPitch.nativeMonitor.supported() &&
      (this.micPitch.detectedInputChannels() > 1 || this.micPitch.inputChannelMode() !== 'sum'),
  );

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

  /** Maps the raw noise-gate threshold onto the post-trim VU meter scale (-54..-6 dBFS). */
  readonly vuGateMarkerPercent = computed(() => {
    const postTrimThreshold = this.micPitch.gateThresholdDb() + this.micPitch.inputTrimDb();
    return Math.max(0, Math.min(100, ((postTrimThreshold + 54) / 48) * 100));
  });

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

  readonly vuStatusText = computed(() => {
    if (this.micPitch.feedbackAlert()) return 'Feedback muted';
    if (this.micPitch.muted()) return 'Muted';
    if (this.micPitch.isClipping()) return 'Clipping';
    if (this.micPitch.noiseGateEnabled()) {
      return this.micPitch.gateOpen() ? 'Gate open' : 'Gated';
    }
    const latency = this.micPitch.activeLatencyBadge();
    if (latency) return latency;
    return this.micPitch.activeCaptureMeta() || 'Ready';
  });

  readonly fxGroups = computed(() => {
    const all = this.voiceFx.effects();
    return FX_GROUP_META.map((group) => ({
      ...group,
      items: all.filter((fx) => fx.category === group.id),
    }));
  });

  readonly songProfileBadge = computed(() => {
    if (this.voiceFx.bypassedForCalibration()) return 'Bypassed';
    if (this.voiceFx.loadingProfile()) return 'Loading…';
    if (!this.voiceFx.hasSongProfile()) return 'Manual';
    return `${this.voiceFx.detectedEffectCount()} in song`;
  });

  readonly fxVisuallyBypassed = computed(
    () => !this.voiceFx.masterEnabled() || this.voiceFx.bypassedForCalibration(),
  );

  readonly triggerTooltip = computed(() => {
    const key = this.micMuteShortcutLabel();
    const keyHint = key ? ` (${key})` : '';
    const parts: string[] = ['Mic & Voice FX'];
    if (this.micPitch.feedbackAlert()) {
      parts.push(`Monitor auto-muted (feedback at ${this.formattedFeedbackFreq()})`);
      return parts.join(' · ');
    }
    if (this.micPitch.active()) {
      if (this.micPitch.muted()) {
        parts.push(`Mic muted${keyHint}`);
      } else {
        parts.push(
          this.micPitch.monitorEnabled()
            ? `Monitor on${keyHint}`
            : `Mic listening${keyHint}`,
        );
      }
    } else {
      parts.push(`Mic off${keyHint}`);
    }
    if (this.voiceFx.masterEnabled()) {
      parts.push(`FX ${this.voiceFx.activeEffectCount()} on`);
    } else {
      parts.push('FX bypassed');
    }
    if (this.vocalPocket.depth() > 0.005) {
      parts.push(`Pocket ${this.vocalPocket.depthPercent()}%`);
    }
    return parts.join(' · ');
  });

  constructor() {
    // Keep sticky header/footer progressive-blur states synced across tab & content changes.
    effect((onCleanup) => {
      this.activeTab();
      this.micPitch.active();
      this.micPitch.muted();
      this.micPitch.lastCalibration();
      this.micPitch.feedbackAlert();
      this.micPitch.error();
      this.voiceFx.effects();
      this.showChannelSelector();

      const el = this.scrollHost()?.nativeElement;
      if (!el) {
        this.headerStuck.set(false);
        this.footerStuck.set(false);
        return;
      }

      const sync = (): void => {
        if (el.isConnected) this.updateStickyState(el);
      };
      let roFrame: number | null = null;
      const scheduleSync = (): void => {
        if (roFrame !== null) return;
        roFrame = requestAnimationFrame(() => {
          roFrame = null;
          this.ngZone.run(sync);
        });
      };
      const observer =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;

      this.ngZone.runOutsideAngular(() => {
        observer?.observe(el);
        for (const child of Array.from(el.children)) {
          observer?.observe(child);
        }
      });

      const frame = requestAnimationFrame(sync);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        if (roFrame !== null) cancelAnimationFrame(roFrame);
        observer?.disconnect();
      });
    });

    // Keep native WASAPI health stats (sample rate, drift ppm, xruns) fresh while Setup tab is open.
    effect((onCleanup) => {
      const onSetup = this.activeTab() === 'setup';
      const running = this.micPitch.nativeMonitor.running();
      if (!onSetup || !running) return;

      void this.micPitch.nativeMonitor.refreshStatus();
      let timer: ReturnType<typeof setInterval> | null = null;
      this.ngZone.runOutsideAngular(() => {
        timer = setInterval(() => {
          void this.micPitch.nativeMonitor.refreshStatus();
        }, 2500);
      });
      onCleanup(() => {
        if (timer !== null) clearInterval(timer);
      });
    });
  }

  selectTab(tab: MicPopoverTab): void {
    if (this.activeTab() === tab) return;
    this.activeTab.set(tab);
    const el = this.scrollHost()?.nativeElement;
    if (el) {
      el.scrollTop = 0;
      requestAnimationFrame(() => this.updateStickyState(el));
    }
  }

  onTabKeydown(event: KeyboardEvent): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (this.activeTabIndex() + delta + POPOVER_TABS.length) % POPOVER_TABS.length;
    this.selectTab(POPOVER_TABS[nextIdx].id);
  }

  onScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
  }

  onTriggerInteract(): void {
    void this.micPitch.refreshDevices();
    if (this.micPitch.nativeMonitor.running()) {
      void this.micPitch.nativeMonitor.refreshStatus();
    }
    const el = this.scrollHost()?.nativeElement;
    if (el) {
      requestAnimationFrame(() => this.updateStickyState(el));
    }
  }

  captureModeLabel(mode: MicCaptureMode): string {
    return CAPTURE_MODE_LABELS[mode] ?? mode;
  }

  roundWhole(value: number): number {
    return Math.round(value);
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

  toggleMicMute(): void {
    this.micPitch.toggleMute(false);
  }

  toggleMonitor(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    void this.micPitch.setMonitorEnabled(checked);
  }

  setMonitorVolume(event: Event): void {
    this.micPitch.setMonitorVolume(Number((event.target as HTMLInputElement).value));
  }

  resetMonitorVolume(): void {
    if (!this.micPitch.monitorEnabled()) return;
    this.micPitch.setMonitorVolume(1.0);
  }

  setVocalPocketDepth(event: Event): void {
    this.vocalPocket.setDepth(Number((event.target as HTMLInputElement).value));
  }

  resetVocalPocket(): void {
    this.vocalPocket.setDepth(0);
  }

  applyPocketPreset(id: VocalPocketPresetId): void {
    this.vocalPocket.applyPreset(id);
  }

  setInputTrim(event: Event): void {
    this.micPitch.setInputTrimDb(Number((event.target as HTMLInputElement).value));
  }

  resetInputTrimOnly(): void {
    const cal = this.micPitch.lastCalibration();
    this.micPitch.setInputTrimDb(cal ? cal.appliedTrimDb : -8);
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

  openCalibrationModal(): void {
    this.calModal.open(false);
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

  setInputChannelMode(mode: MicInputChannelMode): void {
    this.micPitch.setInputChannelMode(mode);
  }

  setPreferNativeMonitor(event: Event): void {
    this.micPitch.nativeMonitor.setPreferNative((event.target as HTMLInputElement).checked);
  }

  setExclusiveCapture(event: Event): void {
    this.micPitch.nativeMonitor.setExclusiveCapture((event.target as HTMLInputElement).checked);
  }

  toggleNoiseGate(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.micPitch.setNoiseGateEnabled(checked);
  }

  setMicDeviceId(id: string): void {
    void this.micPitch.setDevice(id);
  }

  setGateThreshold(event: Event): void {
    this.micPitch.setGateThresholdDb(Number((event.target as HTMLInputElement).value));
  }

  toggleEchoCancellation(event: Event): void {
    if (this.micPitch.monitorEnabled()) return;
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

  applyFxPreset(id: VoiceFxPresetId): void {
    this.voiceFx.applyPreset(id);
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

  resetEffectIntensity(fx: VoiceFxLayerView): void {
    this.voiceFx.setEffectIntensity(fx.id, fx.defaultIntensity);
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
      !this.micPitch.muted() &&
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
    if (!fx.autoSupported) return null;
    if (!this.voiceFx.hasSongProfile() || !fx.detected) return null;
    if (fx.id === 'reverb') {
      const size = this.voiceFx.songFxSummary()?.reverb_size;
      return size ? `${size[0].toUpperCase()}${size.slice(1)} hall` : 'In song';
    }
    if (fx.id === 'delay') {
      const sub = this.voiceFx.songFxSummary()?.delay_subdivision;
      return sub ? `${sub} sync` : 'In song';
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