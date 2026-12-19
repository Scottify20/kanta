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
  untracked,
  viewChild,
} from '@angular/core';
import { LucideRepeat, LucideRotateCcw, LucideX } from '@lucide/angular';
import type { Lyric } from '@braccato/parsers';

import { AudioPlayerService } from '../../../../core/audio/audio-player.service';
import { MicPitchService } from '../../../../core/audio/mic-pitch.service';
import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import {
  extractTimedWordsFromLyrics,
  shiftedKeyLabel,
} from '../../../../core/audio/pitch-guide.util';
import { PracticeLoopService } from '../../../../core/playback/practice-loop.service';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { PitchRibbonRenderer, PracticeTelemetryFrame } from './pitch-ribbon-renderer';

const PRACTICE_TEMPO_STEPS: readonly number[] = [0.85, 0.9, 1];

@Component({
  selector: 'app-pitch-guide-ribbon',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Tooltip, LucideRepeat, LucideRotateCcw, LucideX],
  templateUrl: './pitch-guide-ribbon.html',
  styleUrl: './pitch-guide-ribbon.scss',
})
export class PitchGuideRibbon {
  readonly pitchGuide = inject(PitchGuideService);
  readonly practiceLoop = inject(PracticeLoopService);
  readonly audioPlayer = inject(AudioPlayerService);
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

  private renderer: PitchRibbonRenderer | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private rafId: number | null = null;
  private smoothSongMs = -1;
  private smoothPerfMs = 0;

  private readonly onTelemetry = (frame: PracticeTelemetryFrame): void => {
    const noteEl = this.liveNoteElRef()?.nativeElement;
    const centsEl = this.liveCentsElRef()?.nativeElement;
    const needleEl = this.meterNeedleElRef()?.nativeElement;
    const pillEl = this.meterPillElRef()?.nativeElement;

    if (noteEl) {
      noteEl.textContent = frame.noteLabel ?? '—';
    }
    if (centsEl) {
      if (frame.cents === null) {
        centsEl.textContent = '0¢';
      } else {
        const clamped = Math.max(-99, Math.min(99, frame.cents));
        centsEl.textContent = `${clamped > 0 ? '+' : ''}${clamped}¢`;
      }
    }
    if (needleEl) {
      const pct =
        frame.cents === null ? 50 : Math.max(4, Math.min(96, 50 + (frame.cents / 100) * 46));
      needleEl.style.left = `${pct.toFixed(1)}%`;
    }
    if (pillEl) {
      pillEl.classList.toggle('is-locked', Boolean(frame.locked && frame.noteLabel));
      pillEl.classList.toggle(
        'is-drift',
        Boolean(frame.noteLabel && !frame.locked && frame.cents !== null),
      );
    }
  };

  constructor() {
    this.destroyRef.onDestroy(() => this.teardown());

    // Attach single canvas + ResizeObserver inside NgZone.runOutsideAngular.
    effect((onCleanup) => {
      const canvas = this.canvasRef()?.nativeElement;
      const shell = this.canvasShellRef()?.nativeElement;
      const isActive = this.active();
      if (!canvas || !shell || !isActive) {
        this.teardown();
        return;
      }

      this.renderer = new PitchRibbonRenderer(canvas);
      const syncSize = (): void => {
        if (!this.renderer || !shell.isConnected) return;
        const rect = shell.getBoundingClientRect();
        const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        this.renderer.resize(rect.width, rect.height, rootPx);
        this.drawOnce(performance.now());
      };

      this.ngZone.runOutsideAngular(() => {
        this.resizeObserver = new ResizeObserver(syncSize);
        this.resizeObserver.observe(shell);
        syncSize();
      });

      onCleanup(() => this.teardown());
    });

    // Drive single rAF loop strictly while active (and draw a single static frame when paused).
    effect(() => {
      const isActive = this.active();
      const isPlaying = this.playing();
      this.pitchGuide.guide();
      this.mode();
      this.timedWords();
      this.effectiveSemitones();
      this.tempo();
      this.accentColor();
      this.practiceLoop.enabled();
      this.practiceLoop.startSec();
      this.practiceLoop.endSec();
      this.practiceLoop.countInSec();
      this.songKey();

      untracked(() => {
        if (!isActive || !this.renderer) {
          this.stopLoop();
          return;
        }
        if (isPlaying) {
          this.startLoop();
        } else {
          this.stopLoop();
          this.smoothSongMs = -1;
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

  private formatShortTime(sec: number | null): string {
    if (sec === null || !Number.isFinite(sec)) return '—';
    const whole = Math.max(0, Math.floor(sec));
    const m = Math.floor(whole / 60);
    const s = whole % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  private sampleSmoothSongMs(nowPerfMs: number): number {
    const rawMs = Math.max(0, this.audioPlayer.getLiveCurrentTime() * 1000);
    if (!this.playing()) {
      this.smoothSongMs = rawMs;
      this.smoothPerfMs = nowPerfMs;
      return rawMs;
    }
    const rate = Math.max(0.5, this.tempo() || 1);
    if (this.smoothSongMs < 0) {
      this.smoothSongMs = rawMs;
      this.smoothPerfMs = nowPerfMs;
      return rawMs;
    }
    const dtSec = Math.max(0, Math.min(0.06, (nowPerfMs - this.smoothPerfMs) / 1000));
    let pred = this.smoothSongMs + dtSec * 1000 * rate;
    const err = rawMs - pred;
    if (Math.abs(err) >= 260) {
      pred = rawMs;
    } else {
      pred += err * 0.2;
    }
    this.smoothSongMs = Math.max(0, pred);
    this.smoothPerfMs = nowPerfMs;
    return this.smoothSongMs;
  }

  private drawOnce(nowPerfMs: number): void {
    if (!this.renderer || !this.active()) return;
    const nowSongMs = this.sampleSmoothSongMs(nowPerfMs);
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const reducedGlass = root?.getAttribute('data-reduced-glass') === 'true';
    const reducedMotion =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

    const lookBackMs = 1750;
    const samples = this.micPitch.getRecentPitchSamples(nowPerfMs - lookBackMs);

    const startSec = this.practiceLoop.startSec();
    const endSec = this.practiceLoop.endSec();

    this.renderer.render(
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
        reducedGlass,
        reducedMotion,
        loopStartMs: startSec !== null ? startSec * 1000 : null,
        loopEndMs: endSec !== null ? endSec * 1000 : null,
        loopEnabled: this.practiceLoop.activeLoop(),
        countInSec: this.practiceLoop.countInSec(),
      },
      samples,
      this.canvasShellRef()?.nativeElement ?? null,
      this.mode() === 'practice' ? this.onTelemetry : undefined,
    );
  }

  private startLoop(): void {
    if (this.rafId !== null) return;
    this.ngZone.runOutsideAngular(() => {
      const tick = (nowMs: number): void => {
        this.rafId = null;
        if (!this.active() || !this.renderer) return;
        this.drawOnce(nowMs);
        if (this.playing() && this.active()) {
          this.rafId = requestAnimationFrame(tick);
        }
      };
      this.rafId = requestAnimationFrame(tick);
    });
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private teardown(): void {
    this.stopLoop();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.renderer?.reset();
    this.renderer = null;
    this.smoothSongMs = -1;
  }
}
