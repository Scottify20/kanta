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
import { catchError, EMPTY } from 'rxjs';

import { LearnedTessituraSummary, PerformancesService } from '../api/performances.service';
import type { ScoringDifficulty } from '../api/settings.models';
import { type SongManifest, songArtist, songTitle } from '../api/songs.service';
import { songCover } from '../catalog/catalog.service';
import { PartySessionService } from '../party/party-session.service';
import { PlaybackSettingsService } from '../playback/playback-settings.service';
import { AudioPlayerService } from './audio-player.service';
import { MicPitchService } from './mic-pitch.service';
import { MidiKaraokePlayerService } from './midi-karaoke-player.service';
import { PitchGuideService } from './pitch-guide.service';
import {
  HardestPhraseInfo,
  PerformanceRecap,
  PitchScoringSession,
} from './pitch-scoring.util';

export interface ScoringRecapHandlers {
  onAdvanceNext: () => void;
  onSingAgain: () => void;
  onLoopHardestPhrase: (phrase: HardestPhraseInfo) => void;
}

const LIVE_TELEMETRY_INTERVAL_MS = 400;

function makeRecapId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `recap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  );
}

function buildSongKey(song: Pick<SongManifest, 'artist' | 'album' | 'title'>): string {
  return `${song.artist}::${song.album}::${song.title}`;
}

@Injectable({ providedIn: 'root' })
export class PitchScoringService {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly micPitch = inject(MicPitchService);
  private readonly midiPlayer = inject(MidiKaraokePlayerService, { optional: true });
  private readonly pitchGuide = inject(PitchGuideService);
  private readonly playbackSettings = inject(PlaybackSettingsService);
  private readonly party = inject(PartySessionService);
  private readonly performances = inject(PerformancesService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly scoringEnabled = this.playbackSettings.scoringEnabled;
  readonly difficulty = this.playbackSettings.scoringDifficulty;
  readonly strictUnison = this.playbackSettings.scoringStrictUnison;
  readonly recapAutoDismissSec = this.playbackSettings.scoringRecapAutoDismissSec;

  readonly liveScore = signal<number | null>(null);
  readonly liveScorable = signal<boolean>(true);
  readonly activeRecap = signal<PerformanceRecap | null>(null);
  readonly recapCountdownSec = signal<number | null>(null);
  readonly recapCountdownTotalSec = signal<number | null>(null);
  readonly recapCountdownPaused = signal<boolean>(false);

  readonly isPillVisible = computed(
    () =>
      this.scoringEnabled() &&
      this.audioPlayer.hasMedia &&
      this.pitchGuide.status() === 'ready',
  );

  private session: PitchScoringSession | null = null;
  private sessionGuideRef: unknown = null;
  private sessionSongKey = '';
  private sessionDifficulty: ScoringDifficulty = this.difficulty();
  private sessionStrictUnison = this.strictUnison();
  private micWasActiveForTrack = false;
  private maxObservedTimeSec = 0;
  private lastTelemetryPerfMs = 0;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private handlers: ScoringRecapHandlers | null = null;
  private unsubscribeMic: (() => void) | null = null;

  constructor() {
    // Rebuild scoring session whenever song guide, difficulty, or strict-unison setting changes.
    effect(() => {
      const enabled = this.scoringEnabled();
      const guide = this.pitchGuide.guide();
      const songKey = this.pitchGuide.activeSongKey();
      const diff = this.difficulty();
      const strict = this.strictUnison();
      const shift = this.audioPlayer.effectiveSemitones();

      untracked(() => {
        if (!enabled || !guide) {
          this.resetSession();
          return;
        }
        const needsRebuild =
          this.session === null ||
          this.sessionGuideRef !== guide ||
          this.sessionSongKey !== songKey ||
          this.sessionDifficulty !== diff ||
          this.sessionStrictUnison !== strict;
        if (needsRebuild) {
          this.session = new PitchScoringSession(guide, shift, diff, strict);
          this.sessionGuideRef = guide;
          this.sessionSongKey = songKey;
          this.sessionDifficulty = diff;
          this.sessionStrictUnison = strict;
          this.micWasActiveForTrack = this.micPitch.active() && !this.micPitch.muted();
          this.maxObservedTimeSec = 0;
          this.lastTelemetryPerfMs = 0;
          this.liveScorable.set(this.session.scorable);
          this.liveScore.set(null);
        } else {
          this.session?.updateTranspose(shift);
        }
      });
    });

    // Track whether the mic was actively unmuted during the track.
    effect(() => {
      const micOn = this.micPitch.active() && !this.micPitch.muted();
      const playing = this.audioPlayer.isPlaying();
      untracked(() => {
        if (micOn && playing && this.scoringEnabled()) {
          this.micWasActiveForTrack = true;
        }
      });
    });

    // Subscribe to latency-compensated, bleed-gated mic pitch samples outside Angular's zone.
    this.ngZone.runOutsideAngular(() => {
      this.unsubscribeMic = this.micPitch.onPitchSample((sample) => {
        if (!untracked(() => this.scoringEnabled() && this.audioPlayer.isPlaying())) return;
        if (untracked(() => this.activeRecap() !== null)) return;
        if (!this.session) return;

        const nowSec = sample.songTimeMs / 1000;
        if (nowSec > this.maxObservedTimeSec) {
          this.maxObservedTimeSec = nowSec;
        } else if (this.maxObservedTimeSec > 10 && nowSec < 1.5) {
          // Song restarted cleanly from the beginning; reset scoring accumulator.
          const guide = untracked(() => this.pitchGuide.guide());
          if (guide) {
            this.session = new PitchScoringSession(
              guide,
              untracked(() => this.audioPlayer.effectiveSemitones()),
              this.sessionDifficulty,
              this.sessionStrictUnison,
            );
            this.maxObservedTimeSec = nowSec;
            this.ngZone.run(() => {
              this.liveScore.set(null);
              this.liveScorable.set(this.session?.scorable ?? true);
            });
          }
        }

        if (!this.micWasActiveForTrack) {
          this.micWasActiveForTrack = true;
        }
        this.session.ingestSample(sample);

        const nowPerf = performance.now();
        if (nowPerf - this.lastTelemetryPerfMs < LIVE_TELEMETRY_INTERVAL_MS) return;
        this.lastTelemetryPerfMs = nowPerf;
        const telemetry = this.session.getLiveTelemetry();
        const prevScore = untracked(() => this.liveScore());
        const prevScorable = untracked(() => this.liveScorable());
        if (telemetry.liveScore !== prevScore || telemetry.scorable !== prevScorable) {
          this.ngZone.run(() => {
            if (telemetry.scorable !== prevScorable) this.liveScorable.set(telemetry.scorable);
            if (telemetry.liveScore !== prevScore) this.liveScore.set(telemetry.liveScore);
          });
        }
      });
    });

    this.destroyRef.onDestroy(() => {
      this.unsubscribeMic?.();
      this.unsubscribeMic = null;
      this.stopCountdown();
    });
  }

  bindRecapHandlers(handlers: ScoringRecapHandlers): () => void {
    this.handlers = handlers;
    return () => {
      if (this.handlers === handlers) {
        this.handlers = null;
      }
    };
  }

  setScoringEnabled(enabled: boolean): void {
    this.playbackSettings.setScoringEnabled(enabled);
    if (!enabled) {
      this.dismissRecap(false);
    }
  }

  setDifficulty(difficulty: ScoringDifficulty): void {
    this.playbackSettings.setScoringDifficulty(difficulty);
  }

  setStrictUnison(strict: boolean): void {
    this.playbackSettings.setScoringStrictUnison(strict);
  }

  setRecapAutoDismissSec(seconds: number): void {
    this.playbackSettings.setScoringRecapAutoDismissSec(seconds);
  }

  /**
   * Finalizes the active scoring session at track end and opens the liquid-glass recap card.
   * Returns null when scoring is disabled or the mic was not active during the track.
   */
  finalizeTrackForRecap(song: SongManifest | null, hasNext: boolean): PerformanceRecap | null {
    if (!this.scoringEnabled() || !song) return null;
    if (!this.session) return null;
    if (!this.micWasActiveForTrack && !this.micPitch.active()) return null;

    const singer = this.party.currentSinger();
    const isPractice = this.pitchGuide.isPracticeMode();
    const autoSec = isPractice ? 0 : this.recapAutoDismissSec();

    const recap = this.session.finalize({
      id: makeRecapId(),
      songKey: buildSongKey(song),
      displayTitle: songTitle(song),
      displayArtist: songArtist(song),
      coverUrl: songCover(song) ?? null,
      singerId: singer?.id ?? null,
      singerName: singer?.name ?? null,
      singerColor: singer?.accentColor ?? '#6fd3e3',
      keyShift: this.audioPlayer.effectiveSemitones(),
      hasNext,
      isPracticeMode: isPractice,
      autoDismissSec: autoSec,
      createdAtMs: Date.now(),
    });

    this.activeRecap.set(recap);
    this.recapCountdownPaused.set(false);
    if (autoSec > 0 && !isPractice) {
      this.startCountdown(autoSec);
    } else {
      this.stopCountdown();
      this.recapCountdownSec.set(null);
      this.recapCountdownTotalSec.set(null);
    }

    if (recap.scorable && recap.score !== null && recap.subMetrics && recap.singerId) {
      this.persistPerformance(recap);
    }

    // Play a tasteful SoundFont recap fanfare when available.
    try {
      const bus = this.audioPlayer.getAuxBus?.();
      if (bus && this.midiPlayer?.playRecapFanfare) {
        const rankKey = recap.scorable && recap.rank ? recap.rank : 'free';
        void this.midiPlayer.playRecapFanfare(rankKey, recap.isNewBest, bus.context, bus.input);
      }
    } catch {
      // Non-fatal if audio context or SoundFont is unavailable.
    }

    return recap;
  }

  private persistPerformance(recap: PerformanceRecap): void {
    if (!recap.singerId || recap.score === null || !recap.subMetrics) return;
    const recapId = recap.id;
    const singerId = recap.singerId;
    this.performances
      .savePerformance({
        singer_id: singerId,
        song_key: recap.songKey,
        display_title: recap.displayTitle,
        display_artist: recap.displayArtist,
        score: recap.score,
        pitch_accuracy: recap.subMetrics.pitchAccuracy,
        tone_stability: recap.subMetrics.toneStability,
        timing_phrasing: recap.subMetrics.timingPhrasing,
        dynamics_range: recap.subMetrics.dynamicsRange,
        key_shift: recap.keyShift,
        difficulty: recap.difficulty,
        reference_tier: recap.referenceTier,
        scorable_ms: recap.scorableMs,
        semitone_bins: recap.semitoneBins,
      })
      .pipe(catchError(() => EMPTY))
      .subscribe((res) => {
        const cur = this.activeRecap();
        if (cur && cur.id === recapId) {
          this.activeRecap.set({
            ...cur,
            isNewBest: res.is_new_best,
            bestScore: res.best_score,
          });
        }
        if (res.learned_tessitura) {
          this.applyLearnedTessitura(singerId, res.learned_tessitura);
        }
      });
  }

  private applyLearnedTessitura(singerId: string, learned: LearnedTessituraSummary): void {
    this.party.applyLearnedTessitura(singerId, {
      minHz: learned.min_hz,
      maxHz: learned.max_hz,
      weight: learned.blend_weight,
      performances: learned.performance_count,
    });
  }

  toggleRecapCountdownPause(): void {
    if (this.recapCountdownSec() === null) return;
    this.recapCountdownPaused.update((p) => !p);
  }

  dismissRecap(advanceNext: boolean): void {
    const hadRecap = this.activeRecap() !== null;
    this.midiPlayer?.stopRecapFanfare?.();
    this.stopCountdown();
    this.recapCountdownSec.set(null);
    this.recapCountdownTotalSec.set(null);
    this.recapCountdownPaused.set(false);
    this.activeRecap.set(null);
    if (hadRecap && advanceNext) {
      this.handlers?.onAdvanceNext();
    }
  }

  singAgainFromRecap(): void {
    this.midiPlayer?.stopRecapFanfare?.();
    this.stopCountdown();
    this.recapCountdownSec.set(null);
    this.recapCountdownTotalSec.set(null);
    this.recapCountdownPaused.set(false);
    this.activeRecap.set(null);
    const guide = this.pitchGuide.guide();
    if (guide) {
      this.session = new PitchScoringSession(
        guide,
        this.audioPlayer.effectiveSemitones(),
        this.difficulty(),
        this.strictUnison(),
      );
      this.maxObservedTimeSec = 0;
      this.liveScore.set(null);
      this.liveScorable.set(this.session.scorable);
    }
    this.handlers?.onSingAgain();
  }

  loopHardestPhraseFromRecap(): void {
    const phrase = this.activeRecap()?.hardestPhrase;
    if (!phrase) return;
    this.midiPlayer?.stopRecapFanfare?.();
    this.stopCountdown();
    this.recapCountdownSec.set(null);
    this.recapCountdownTotalSec.set(null);
    this.recapCountdownPaused.set(false);
    this.activeRecap.set(null);
    this.handlers?.onLoopHardestPhrase(phrase);
  }

  private resetSession(): void {
    this.session = null;
    this.sessionGuideRef = null;
    this.sessionSongKey = '';
    this.micWasActiveForTrack = false;
    this.maxObservedTimeSec = 0;
    this.lastTelemetryPerfMs = 0;
    this.liveScore.set(null);
    this.liveScorable.set(true);
  }

  private startCountdown(seconds: number): void {
    this.stopCountdown();
    const initial = Math.max(1, Math.round(seconds));
    this.recapCountdownTotalSec.set(initial);
    this.recapCountdownSec.set(initial);
    this.ngZone.runOutsideAngular(() => {
      this.countdownTimer = setInterval(() => {
        if (untracked(() => this.recapCountdownPaused())) return;
        const cur = untracked(() => this.recapCountdownSec());
        if (cur === null) {
          this.stopCountdown();
          return;
        }
        if (cur <= 1) {
          this.ngZone.run(() => this.dismissRecap(true));
          return;
        }
        this.ngZone.run(() => this.recapCountdownSec.set(cur - 1));
      }, 1000);
    });
  }

  private stopCountdown(): void {
    if (this.countdownTimer !== null) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  }
}
