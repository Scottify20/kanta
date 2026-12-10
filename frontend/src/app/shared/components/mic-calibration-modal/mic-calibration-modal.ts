import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  Injectable,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  LucideCheck,
  LucideCircleAlert,
  LucideHeadphones,
  LucideMic,
  LucideRotateCcw,
  LucideVolume2,
  LucideX,
} from '@lucide/angular';

import { Tooltip } from '../../directives/tooltip';
import { MicCaptureMode, MicPitchService } from '../../services/mic-pitch.service';
import { PopupStateService } from '../../services/popup-state.service';

type ModalPhase = 'intro' | 'running' | 'review' | 'failed';

const RING_RADIUS = 56;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const CAPTURE_MODE_LABELS: Record<MicCaptureMode, string> = {
  studio: 'Studio',
  'os-voice': 'OS Voice',
  denoise: 'Denoise',
};

const BAND_LABELS = ['Low', 'Body', 'Clarity', 'Air'] as const;

@Component({
  selector: 'app-mic-calibration-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Tooltip,
    LucideCheck,
    LucideCircleAlert,
    LucideHeadphones,
    LucideMic,
    LucideRotateCcw,
    LucideVolume2,
    LucideX,
  ],
  templateUrl: './mic-calibration-modal.html',
  styleUrl: './mic-calibration-modal.scss',
})
export class MicCalibrationModal implements OnDestroy {
  readonly micPitch = inject(MicPitchService);

  readonly ringRadius = RING_RADIUS;
  readonly ringCircumference = RING_CIRCUMFERENCE;
  readonly bandLabels = BAND_LABELS;

  readonly phase = signal<ModalPhase>('intro');
  readonly failureReason = signal('');

  private closeCallback: (() => void) | null = null;
  private wasRunning = false;
  private startedMicForModal = false;

  readonly modeLabel = computed(
    () => CAPTURE_MODE_LABELS[this.micPitch.captureMode()] ?? this.micPitch.captureMode(),
  );

  readonly activeStepIndex = computed(() => {
    const p = this.phase();
    if (p === 'review') return 2;
    const stage = this.micPitch.calibrationStage();
    if (stage === 'waiting-voice' || stage === 'voice') return 1;
    return 0;
  });

  readonly ringDashOffset = computed(() => {
    if (this.phase() === 'review') return 0;
    const prog = Math.max(0, Math.min(1, this.micPitch.calibrationProgress()));
    return RING_CIRCUMFERENCE * (1 - prog);
  });

  readonly haloScale = computed(() => {
    if (this.phase() !== 'running') return 1;
    const level = this.micPitch.inputLevel();
    return 1 + Math.min(0.28, level * 0.28);
  });

  readonly stageHeadline = computed(() => {
    const p = this.phase();
    if (p === 'intro') return 'Studio mic calibration';
    if (p === 'review') return 'Calibration ready';
    if (p === 'failed') return 'Calibration paused';

    const stage = this.micPitch.calibrationStage();
    if (stage === 'room') return 'Hold still & stay quiet';
    if (stage === 'waiting-voice') return 'Now sing or speak naturally';
    return 'Keep going — sampling your voice';
  });

  readonly stageInstruction = computed(() => {
    const p = this.phase();
    if (p === 'intro') {
      return 'Kanta measures your room noise floor first, then listens to 2.5 seconds of your voice to match your loudness to the mix, tame proximity mud, and tune vocal leveling.';
    }
    if (p === 'review') {
      const cal = this.micPitch.lastCalibration();
      if (cal?.clipped) {
        return 'Your mic clipped slightly during capture. Lower your Windows microphone level by ~10–15% for cleanest headroom.';
      }
      return 'Profile saved for this microphone and capture mode. Speak now or toggle Raw A/B to hear the difference.';
    }
    if (p === 'failed') {
      return this.failureReason() || 'Not enough voice was captured. Move closer to the mic and try again.';
    }

    const stage = this.micPitch.calibrationStage();
    if (stage === 'room') {
      return 'Measuring background hum and room spectrum so EQ boosts never amplify room hiss.';
    }
    if (stage === 'waiting-voice') {
      return 'Sing a chorus line at your usual distance. Breathing pauses automatically pause the meter.';
    }
    const t = this.micPitch.calibrationTelemetry();
    const rem = Math.max(0, t.targetVoicedSeconds - t.voicedSeconds).toFixed(1);
    return `Capturing vocal tone & dynamics (${rem}s of voice remaining).`;
  });

  readonly liveCoachingPill = computed<{
    text: string;
    tone: 'neutral' | 'good' | 'warn' | 'danger';
  } | null>(() => {
    if (this.phase() !== 'running') return null;
    const t = this.micPitch.calibrationTelemetry();
    const stage = this.micPitch.calibrationStage();
    if (stage === 'room') {
      return t.hint === 'room-noisy'
        ? { text: 'Room noise detected — stay quiet', tone: 'warn' }
        : { text: 'Quiet room — measuring floor…', tone: 'good' };
    }
    if (t.hint === 'clipping') {
      return { text: 'Clipping — step back or lower mic gain', tone: 'danger' };
    }
    if (t.hint === 'too-quiet') {
      return { text: 'A bit quiet — sing closer to the mic', tone: 'warn' };
    }
    if (t.hint === 'good-level' && t.voicedActive) {
      return { text: 'Great level — keep singing', tone: 'good' };
    }
    return { text: 'Listening for your voice…', tone: 'neutral' };
  });

  readonly eqPreviewBars = computed(() => {
    const cal = this.micPitch.lastCalibration();
    if (!cal) return [];
    const make = (label: string, freq: string, db: number, maxAbs: number) => ({
      label,
      freq,
      db,
      formatted: `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`,
      heightPct: Math.max(8, Math.min(100, (Math.abs(db) / maxAbs) * 100)),
      direction: db > 0.05 ? 'boost' : db < -0.05 ? 'cut' : 'flat',
    });
    return [
      make('Mud cut', '220 Hz', cal.lowEqDb, 4.5),
      make('Clarity', '3.4 kHz', cal.presenceEqDb, 3.0),
      make('Air', '7.5 kHz', cal.airEqDb, 2.5),
    ];
  });

  constructor() {
    effect(() => {
      const running = this.micPitch.calibrating();
      const msg = this.micPitch.calibrationMessage();
      const cal = this.micPitch.lastCalibration();

      untracked(() => {
        if (running) {
          this.wasRunning = true;
          this.phase.set('running');
        } else if (this.wasRunning) {
          this.wasRunning = false;
          if (cal && msg && !/no voice|not enough|cancel/i.test(msg)) {
            this.phase.set('review');
          } else if (msg) {
            this.failureReason.set(msg);
            this.phase.set('failed');
          } else {
            this.phase.set('intro');
          }
        }
      });
    });
  }

  bandScaleTransform(val: number): string {
    return `scaleY(${Math.max(0.08, val).toFixed(3)})`;
  }

  roundValue(val: number): number {
    return Math.round(val);
  }

  initialize(autoStart: boolean, onClose: () => void): void {
    this.closeCallback = onClose;
    this.startedMicForModal = false;
    this.wasRunning = false;
    this.failureReason.set('');
    this.micPitch.setCalibrationCompareDry(false);

    if (autoStart) {
      void this.beginCalibration();
    } else {
      this.phase.set('intro');
    }
  }

  ngOnDestroy(): void {
    this.micPitch.finishCalibrationSession();
    if (this.startedMicForModal && !this.micPitch.monitorEnabled()) {
      this.micPitch.stop();
    }
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(event: Event): void {
    event.preventDefault();
    this.close();
  }

  async beginCalibration(): Promise<void> {
    this.failureReason.set('');
    const micWasOff = !this.micPitch.active();
    const ok = await this.micPitch.startCalibration();
    if (ok && micWasOff) {
      this.startedMicForModal = true;
    } else if (!ok) {
      this.failureReason.set(
        this.micPitch.error() || 'Could not access your microphone. Check permissions and try again.',
      );
      this.phase.set('failed');
    }
  }

  cancelRun(): void {
    this.wasRunning = false;
    this.micPitch.cancelCalibration();
    this.phase.set('intro');
  }

  toggleCompareDry(): void {
    this.micPitch.setCalibrationCompareDry(!this.micPitch.calibrationCompareDry());
  }

  toggleLiveMonitor(): void {
    void this.micPitch.setMonitorEnabled(!this.micPitch.monitorEnabled());
  }

  close(): void {
    this.micPitch.finishCalibrationSession();
    this.closeCallback?.();
  }
}

@Injectable({ providedIn: 'root' })
export class MicCalibrationModalService {
  private readonly overlay = inject(Overlay);
  private readonly popups = inject(PopupStateService);
  private overlayRef: OverlayRef | null = null;

  readonly isOpen = signal(false);

  open(autoStart = false): void {
    this.popups.closeAll();
    if (this.overlayRef) return;

    this.isOpen.set(true);
    const ref = this.overlay.create({
      positionStrategy: this.overlay.position().global().centerHorizontally().centerVertically(),
      scrollStrategy: this.overlay.scrollStrategies.block(),
      panelClass: 'kanta-mic-cal-pane',
    });
    this.overlayRef = ref;
    const compRef = ref.attach(new ComponentPortal(MicCalibrationModal));
    compRef.instance.initialize(autoStart, () => this.close());
  }

  close(): void {
    if (!this.overlayRef) return;
    this.overlayRef.dispose();
    this.overlayRef = null;
    this.isOpen.set(false);
  }
}