import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  LucideMaximize2,
  LucideMinimize2,
  LucideRepeat,
  LucideRotateCcw,
  LucideX,
} from '@lucide/angular';
import type { Lyric } from '@braccato/parsers';

import { AudioPlayerService } from '../../../../core/audio/audio-player.service';
import { MicPitchService } from '../../../../core/audio/mic-pitch.service';
import type { MicPitchSample } from '../../../../core/audio/mic-pitch.util';
import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import {
  extractTimedWordsFromLyrics,
  shiftedKeyLabel,
} from '../../../../core/audio/pitch-guide.util';
import { PlaybackSettingsService } from '../../../../core/playback/playback-settings.service';
import { PracticeLoopService } from '../../../../core/playback/practice-loop.service';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { MonotonicPlayheadClock, RibbonRafController } from './pitch-ribbon-clock';
import { PitchRibbonRenderer, PracticeTelemetryFrame } from './pitch-ribbon-renderer';

const PRACTICE_TEMPO_STEPS: readonly number[] = [0.85, 0.9, 1];
const LOOK_BACK_MS = 1750;
// Track half-width is 3.6rem; needle travel is ±46% (±1.656rem) around center.
const NEEDLE_MAX_OFFSET_REM = 1.656;

@Component({
  selector: 'app-pitch-guide-ribbon',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Tooltip, LucideMaximize2, LucideMinimize2, LucideRepeat, LucideRotateCcw, LucideX],
  templateUrl: './pitch-guide-ribbon.html',
  styleUrl: './pitch-guide-ribbon.scss',
})
export class PitchGuideRibbon {
  readonly pitchGuide = inject(PitchGuideService);
  readonly practiceLoop = inject(PracticeLoopService);
  readonly audioPlayer = inject(AudioPlayerService);
  private readonly playbackSettings = inject(PlaybackSettingsService);
  private readonly micPitch = inject(MicPitchService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  private readonly canvasShellRef = viewChild<ElementRef<HTMLElement>>('canvasShell');
  private readonly canvasRef = viewChild<ElementRef<HTMLCanvasElement>>('ribbonCanvas');
  private readonly liveNoteElRef = viewChild<ElementRef<HTMLElement>>('liveNoteEl');
  private readonly liveCentsElRef = viewChild<ElementRef<HTMLElement>>('liveCentsEl');
  private readonly meterNeedleElRef = viewChild<ElementRef<HTMLElement>>('meterNeedleEl');
  private readonly meterPillElRef = viewChild<ElementRef<HTMLElement>>('meterPillEl');

  readonly active = input(true);
  readonly mode = input<'ribbon' | 'practice'>('ribbon');
  readonly lyrics = input<Lyric[] | null>(null);
  readonly lyricsOffsetMs = input<number>(0);
  readonly songKey = input('');
  readonly playing = input(false);
  readonly tempo = input(1);
  readonly effectiveSemitones = input(0);
  readonly accentColor = input('#71cfa9');
  readonly showWords = input(true);
  readonly ribbonScale = input(1);
  readonly expanded = input(false);
  readonly canExpand = input(false);

  readonly toggleExpand = output<void>();

  readonly tempoSteps = PRACTICE_TEMPO_STEPS;

  readonly timedWords = computed(() =>
    extractTimedWordsFromLyrics(this.lyrics(), this.lyricsOffsetMs()),
  );

  readonly keyBadgeLabel = computed(() => {
    const g = this.pitchGuide.guide();
    if (!g) return null;
    return shiftedKeyLabel(
      g.payload.key_tonic,
      g.payload.key_mode,
      this.effectiveSemitones(),
    );
  });

  readonly isTier4 = computed(() => {
    const g = this.pitchGuide.guide();
    return Boolean(g && (g.payload.tier === 4 || g.notes.length === 0));
  });

  readonly statusLabel = computed(() => {
    const st = this.pitchGuide.status();
    if (st === 'deferred') return 'Waiting for separation…';
    if (st === 'loading') return 'Analyzing pitch…';
    return null;
  });

  readonly loopStartLabel = computed(() => this.formatShortTime(this.practiceLoop.startSec()));
  readonly loopEndLabel = computed(() => this.formatShortTime(this.practiceLoop.endSec()));
  readonly countInLabel = computed(() => {
    const c = this.practiceLoop.countInSec();
    return c <= 0 ? 'No count-in' : `${c}s count-in`;
  });

  readonly canvasRevision = signal(0);

  private renderer: PitchRibbonRenderer | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private reducedGlassObserver: MutationObserver | null = null;
  private reducedMotionMql: MediaQueryList | null = null;
  private reducedGlass = false;
  private reducedMotion = false;
  private contextLost = false;
  private useSoftwareCanvas = false;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private unlistenGpuExit: (() => void) | null = null;
  private lastSongKey = '';
  private lastGuideRef: unknown = null;

  private readonly playheadClock = new MonotonicPlayheadClock();
  private readonly sampleScratch: MicPitchSample[] = [];
  private readonly rafController = new RibbonRafController((nowMs) => {
    if (!this.active() || !this.renderer) return false;
    this.drawOnce(nowMs);
    return this.playing() && this.active();
  });

  // Diffed Practice HUD caches so unchanged values skip DOM mutations.
  private lastNoteText = '';
  private lastCentsText = '';
  private lastNeedleOffsetRem = NaN;
  private lastPillLocked = false;
  private lastPillDrift = false;

  private readonly onReducedMotionChange = (event: MediaQueryListEvent): void => {
    this.reducedMotion = event.matches;
  };

  private readonly onTelemetry = (frame: PracticeTelemetryFrame): void => {
    const noteText = frame.noteLabel ?? '—';
    if (noteText !== this.lastNoteText) {
      const noteEl = this.liveNoteElRef()?.nativeElement;
      if (noteEl) {
        noteEl.textContent = noteText;
        this.lastNoteText = noteText;
      }
    }

    let centsText = '0¢';
    let needleOffsetRem = 0;
    if (frame.cents !== null) {
      const clamped = Math.max(-99, Math.min(99, frame.cents));
      centsText = `${clamped > 0 ? '+' : ''}${clamped}¢`;
      needleOffsetRem = Math.max(-1, Math.min(1, frame.cents / 100)) * NEEDLE_MAX_OFFSET_REM;
    }

    if (centsText !== this.lastCentsText) {
      const centsEl = this.liveCentsElRef()?.nativeElement;
      if (centsEl) {
        centsEl.textContent = centsText;
        this.lastCentsText = centsText;
      }
    }

    const roundedOffset = Math.round(needleOffsetRem * 100) / 100;
    if (roundedOffset !== this.lastNeedleOffsetRem) {
      const needleEl = this.meterNeedleElRef()?.nativeElement;
      if (needleEl) {
        needleEl.style.transform = `translate3d(calc(-50% + ${roundedOffset.toFixed(2)}rem), -50%, 0)`;
        this.lastNeedleOffsetRem = roundedOffset;
      }
    }

    const isLocked = Boolean(frame.locked && frame.noteLabel);
    const isDrift = Boolean(frame.noteLabel && !frame.locked && frame.cents !== null);
    if (isLocked !== this.lastPillLocked || isDrift !== this.lastPillDrift) {
      const pillEl = this.meterPillElRef()?.nativeElement;
      if (pillEl) {
        if (isLocked !== this.lastPillLocked) {
          pillEl.classList.toggle('is-locked', isLocked);
          this.lastPillLocked = isLocked;
        }
        if (isDrift !== this.lastPillDrift) {
          pillEl.classList.toggle('is-drift', isDrift);
          this.lastPillDrift = isDrift;
        }
      }
    }
  };

  constructor() {
    this.initEnvironmentObservers();
    this.initGpuExitListener();
    this.destroyRef.onDestroy(() => {
      if (this.recoveryTimer !== null) {
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
      }
      this.unlistenGpuExit?.();
      this.unlistenGpuExit = null;
      this.teardown();
      this.destroyEnvironmentObservers();
    });

    // Attach single canvas + ResizeObserver inside NgZone.runOutsideAngular.
    effect((onCleanup) => {
      this.canvasRevision();
      const canvas = this.canvasRef()?.nativeElement;
      const shell = this.canvasShellRef()?.nativeElement;
      const isActive = this.active();
      if (!canvas || !shell || !isActive) {
        this.teardown();
        return;
      }

      this.contextLost = false;
      this.renderer = new PitchRibbonRenderer(canvas, this.useSoftwareCanvas);
      const syncSize = (): void => {
        if (this.contextLost || !this.renderer || !shell.isConnected) return;
        const rect = shell.getBoundingClientRect();
        const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        this.renderer.resize(rect.width, rect.height, rootPx);
        this.drawOnce(performance.now());
      };
      const onContextLost = (ev: Event): void => {
        ev.preventDefault();
        this.scheduleCanvasRecovery();
      };
      const onContextRestored = (): void => {
        this.contextLost = false;
        this.renderer?.dispose();
        this.renderer = new PitchRibbonRenderer(canvas, this.useSoftwareCanvas);
        syncSize();
        if (untracked(() => this.playing())) {
          this.startLoop();
        }
      };

      this.ngZone.runOutsideAngular(() => {
        canvas.addEventListener('contextlost', onContextLost);
        canvas.addEventListener('contextrestored', onContextRestored);
        this.resizeObserver = new ResizeObserver(syncSize);
        this.resizeObserver.observe(shell);
        syncSize();
        if (untracked(() => this.playing())) {
          this.startLoop();
        }
      });

      onCleanup(() => {
        canvas.removeEventListener('contextlost', onContextLost);
        canvas.removeEventListener('contextrestored', onContextRestored);
        this.teardown();
      });
    });

    // Reset clock and renderer cleanly on track change.
    effect(() => {
      const key = this.songKey();
      untracked(() => {
        if (key !== this.lastSongKey) {
          this.lastSongKey = key;
          this.playheadClock.reset();
          this.renderer?.reset();
        }
      });
    });

    // Drive single rAF loop strictly while active (and draw a single static frame when paused).
    effect(() => {
      const isActive = this.active();
      const isPlaying = this.playing();
      const currentGuide = this.pitchGuide.guide();
      this.mode();
      this.timedWords();
      this.showWords();
      this.ribbonScale();
      this.expanded();
      this.effectiveSemitones();
      this.tempo();
      this.accentColor();
      this.practiceLoop.enabled();
      this.practiceLoop.startSec();
      this.practiceLoop.endSec();
      this.practiceLoop.countInSec();
      this.songKey();

      untracked(() => {
        if (currentGuide !== this.lastGuideRef) {
          this.lastGuideRef = currentGuide;
          this.playheadClock.reset();
        }
        if (!isActive || !this.renderer) {
          this.stopLoop();
          return;
        }
        if (isPlaying) {
          this.startLoop();
        } else {
          this.stopLoop();
          this.playheadClock.reset();
          this.ngZone.runOutsideAngular(() => this.drawOnce(performance.now()));
        }
      });
    });
  }

  setPointA(): void {
    this.practiceLoop.setPointA(
      this.audioPlayer.getLiveCurrentTime(),
      this.audioPlayer.duration(),
    );
  }

  setPointB(): void {
    this.practiceLoop.setPointB(
      this.audioPlayer.getLiveCurrentTime(),
      this.audioPlayer.duration(),
    );
  }

  toggleLoop(): void {
    this.practiceLoop.toggleLoop(
      this.audioPlayer.getLiveCurrentTime(),
      this.audioPlayer.duration(),
    );
  }

  cycleCountIn(): void {
    this.practiceLoop.cycleCountIn();
  }

  jumpToA(): void {
    this.practiceLoop.jumpToLoopStart();
  }

  clearLoop(): void {
    this.practiceLoop.clearLoop();
  }

  setTempo(rate: number): void {
    void this.audioPlayer.setTempo(rate);
  }

  isTempoSelected(rate: number): boolean {
    return Math.abs(this.audioPlayer.tempo() - rate) < 0.01;
  }

  private initGpuExitListener(): void {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    let disposed = false;
    this.destroyRef.onDestroy(() => {
      disposed = true;
    });
    this.ngZone.runOutsideAngular(() => {
      void import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen('kanta:gpu-process-exited', () => {
            this.scheduleCanvasRecovery();
          }),
        )
        .then((unlisten) => {
          if (disposed) {
            unlisten();
          } else {
            this.unlistenGpuExit = unlisten;
          }
        })
        .catch(() => undefined);
    });
  }

  private scheduleCanvasRecovery(): void {
    this.contextLost = true;
    this.useSoftwareCanvas = true;
    this.stopLoop();
    if (this.recoveryTimer !== null) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (!untracked(() => this.active())) return;
      this.ngZone.run(() => this.canvasRevision.update((v) => v + 1));
    }, 120);
  }

  private initEnvironmentObservers(): void {
    if (typeof document !== 'undefined') {
      const root = document.documentElement;
      this.reducedGlass = root.getAttribute('data-reduced-glass') === 'true';
      if (typeof MutationObserver !== 'undefined') {
        this.ngZone.runOutsideAngular(() => {
          this.reducedGlassObserver = new MutationObserver(() => {
            this.reducedGlass = root.getAttribute('data-reduced-glass') === 'true';
          });
          this.reducedGlassObserver.observe(root, {
            attributes: true,
            attributeFilter: ['data-reduced-glass'],
          });
        });
      }
    }

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.reducedMotionMql = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = Boolean(this.reducedMotionMql.matches);
      this.reducedMotionMql.addEventListener?.('change', this.onReducedMotionChange);
    }
  }

  private destroyEnvironmentObservers(): void {
    this.reducedGlassObserver?.disconnect();
    this.reducedGlassObserver = null;
    this.reducedMotionMql?.removeEventListener?.('change', this.onReducedMotionChange);
    this.reducedMotionMql = null;
  }

  private formatShortTime(sec: number | null): string {
    if (sec === null || !Number.isFinite(sec)) return '—';
    const whole = Math.max(0, Math.floor(sec));
    const m = Math.floor(whole / 60);
    const s = whole % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  private readRecentSamples(sincePerfMs: number): readonly MicPitchSample[] {
    if (typeof this.micPitch.copyRecentPitchSamples === 'function') {
      this.micPitch.copyRecentPitchSamples(sincePerfMs, this.sampleScratch);
      return this.sampleScratch;
    }
    return this.micPitch.getRecentPitchSamples(sincePerfMs);
  }

  private drawOnce(nowPerfMs: number): void {
    if (this.contextLost || !this.renderer || !this.active()) return;
    const rawSongMs = Math.max(0, this.audioPlayer.getLiveCurrentTime() * 1000);
    const audioCtxSec =
      typeof this.audioPlayer.getAudioContextTimeSeconds === 'function'
        ? this.audioPlayer.getAudioContextTimeSeconds()
        : null;
    const nowSongMs = this.playheadClock.sample({
      playing: this.playing(),
      rawSongMs,
      perfMs: nowPerfMs,
      audioCtxSec,
      tempo: this.tempo(),
    });

    const samples = this.readRecentSamples(nowPerfMs - LOOK_BACK_MS);
    const startSec = this.practiceLoop.startSec();
    const endSec = this.practiceLoop.endSec();
    const difficulty = this.playbackSettings.scoringDifficulty();
    const octaveFold =
      difficulty === 'casual' ||
      (difficulty === 'standard' && !this.playbackSettings.scoringStrictUnison());

    const rendered = this.renderer.render(
      nowPerfMs,
      nowSongMs,
      {
        guide: this.pitchGuide.guide(),
        timedWords: this.timedWords(),
        lyrics: this.lyrics(),
        lyricsOffsetMs: this.lyricsOffsetMs(),
        mode: this.mode(),
        transposeSemitones: this.effectiveSemitones(),
        tempo: this.tempo(),
        accentColor: this.accentColor(),
        reducedGlass: this.reducedGlass,
        reducedMotion: this.reducedMotion,
        showWords: this.showWords(),
        expanded: this.expanded(),
        isPlaying: this.playing(),
        difficulty,
        octaveFold,
        loopStartMs: startSec !== null ? startSec * 1000 : null,
        loopEndMs: endSec !== null ? endSec * 1000 : null,
        loopEnabled: this.practiceLoop.activeLoop(),
        countInSec: this.practiceLoop.countInSec(),
      },
      samples,
      this.canvasShellRef()?.nativeElement ?? null,
      this.mode() === 'practice' ? this.onTelemetry : undefined,
    );
    if (!rendered) {
      this.scheduleCanvasRecovery();
    }
  }

  private startLoop(): void {
    if (this.rafController.isRunning) return;
    this.ngZone.runOutsideAngular(() => {
      this.rafController.start();
    });
  }

  private stopLoop(): void {
    this.rafController.stop();
  }

  private teardown(): void {
    this.stopLoop();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.contextLost = false;
    this.playheadClock.reset();
    this.sampleScratch.length = 0;
    this.lastNoteText = '';
    this.lastCentsText = '';
    this.lastNeedleOffsetRem = NaN;
    this.lastPillLocked = false;
    this.lastPillDrift = false;
  }
}
