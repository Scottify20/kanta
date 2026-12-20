import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import { API_URL } from '../api/api-config';
import type { PitchGuideMode } from '../api/settings.models';
import type { SongManifest } from '../api/songs.service';
import { PartySessionService, hzToMidi, noteToMidi } from '../party/party-session.service';
import { PlaybackSettingsService } from '../playback/playback-settings.service';
import { AudioPlayerService, PlaybackSourceMode } from './audio-player.service';
import { MelodyGuideSynthService } from './melody-guide-synth.service';
import { MicPitchService } from './mic-pitch.service';
import {
  DecodedPitchGuide,
  PitchGuideDeferredResponse,
  PitchGuidePayload,
  StemSplitHealth,
  decodePitchGuide,
  shouldShowStemSplitHint,
} from './pitch-guide.util';

export type PitchGuideLoadStatus = 'idle' | 'loading' | 'ready' | 'deferred' | 'error';

const MAX_CACHED_GUIDES = 12;
const DEFAULT_RETRY_AFTER_MS = 5000;
const DISMISSED_STEM_HEALTH_KEY = 'kanta.pitchGuide.dismissedStemHealth.v1';
const MAX_DISMISSED_STEM_HEALTH = 200;

function readDismissedStemHints(): ReadonlySet<string> {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISSED_STEM_HEALTH_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
  } catch {
    return new Set();
  }
}

function writeDismissedStemHints(keys: ReadonlySet<string>): void {
  try {
    const list = Array.from(keys);
    const trimmed =
      list.length > MAX_DISMISSED_STEM_HEALTH
        ? list.slice(list.length - MAX_DISMISSED_STEM_HEALTH)
        : list;
    globalThis.localStorage?.setItem(DISMISSED_STEM_HEALTH_KEY, JSON.stringify(trimmed));
  } catch {
    // storage unavailable
  }
}

function buildSongCacheKey(
  song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
): string {
  return `${song.artist}\u0000${song.album}\u0000${song.title}`;
}

function buildModeCacheKey(songKey: string, mode: PlaybackSourceMode): string {
  return `${songKey}\u0000${mode}`;
}

@Injectable({ providedIn: 'root' })
export class PitchGuideService {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly micPitch = inject(MicPitchService);
  private readonly party = inject(PartySessionService);
  private readonly playbackSettings = inject(PlaybackSettingsService);
  private readonly melodyGuide = inject(MelodyGuideSynthService);
  private readonly destroyRef = inject(DestroyRef);

  readonly mode = this.playbackSettings.pitchGuideMode;
  private readonly fallbackRibbonScale = signal(1);
  private readonly fallbackShowRibbonWords = signal(true);
  private readonly fallbackFocusMode = signal(false);

  readonly ribbonScale = this.playbackSettings.pitchGuideScale ?? this.fallbackRibbonScale;
  readonly showRibbonWords =
    this.playbackSettings.pitchGuideShowWords ?? this.fallbackShowRibbonWords;
  readonly focusMode = this.playbackSettings.pitchGuideFocusMode ?? this.fallbackFocusMode;

  readonly guide = signal<DecodedPitchGuide | null>(null);
  readonly status = signal<PitchGuideLoadStatus>('idle');
  readonly deferredRetryMs = signal<number | null>(null);
  readonly activeSongKey = signal<string>('');

  readonly isRibbonOpen = computed(
    () => this.mode() === 'ribbon' || this.mode() === 'practice',
  );
  readonly isPracticeMode = computed(() => this.mode() === 'practice');
  readonly isDotMode = computed(() => this.mode() === 'dot');
  readonly isGuideNeeded = computed(
    () => this.mode() !== 'off' || Boolean(this.playbackSettings.scoringEnabled?.()),
  );

  private readonly cacheRevision = signal(0);
  private readonly dismissedStemHints = signal<ReadonlySet<string>>(readDismissedStemHints());

  readonly activeStemSplitHealth = computed<StemSplitHealth | null>(
    () => this.guide()?.payload.stem_split_health ?? null,
  );
  readonly showStemSplitHint = computed<boolean>(() =>
    shouldShowStemSplitHint(
      this.activeStemSplitHealth(),
      this.activeSongKey(),
      this.dismissedStemHints(),
    ),
  );

  private readonly cache = new Map<string, DecodedPitchGuide>();
  private pendingSong: (Pick<SongManifest, 'artist' | 'album' | 'title'> & {
    is_midi_only?: boolean;
  }) | null = null;
  private pendingMode: PlaybackSourceMode = 'audio';
  private loadedKey: string | null = null;
  private fetchSeq = 0;
  private abortController: AbortController | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private micOwnedByPitchGuide = false;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.micPitch.setPitchTelemetryDemand?.('pitch-guide', false);
      this.cancelInFlight();
      this.releaseOwnedMic();
    });

    // Keep live pitch telemetry demand synced with Pitch Guide & Scoring.
    effect(() => {
      const needed = this.isGuideNeeded();
      untracked(() => this.micPitch.setPitchTelemetryDemand?.('pitch-guide', needed));
    });

    // Keep live mic octave-continuity prior synced with the active singer's calibrated vocal range.
    effect(() => {
      const singer = this.party.currentSinger();
      let minMidi: number | null = null;
      let maxMidi: number | null = null;
      if (singer) {
        if (singer.minNote) minMidi = noteToMidi(singer.minNote);
        if (singer.maxNote) maxMidi = noteToMidi(singer.maxNote);
        if (minMidi === null && typeof singer.minHz === 'number' && singer.minHz > 50) {
          minMidi = hzToMidi(singer.minHz);
        }
        if (maxMidi === null && typeof singer.maxHz === 'number' && singer.maxHz > 50) {
          maxMidi = hzToMidi(singer.maxHz);
        }
      }
      untracked(() => this.micPitch.setSingerRangePrior(minMidi, maxMidi));
    });

    // Lazily load guide data when pitch guide or scoring is active, and stop owned mic / retries when both are off.
    effect(() => {
      const needed = this.isGuideNeeded();
      untracked(() => {
        if (!needed) {
          this.cancelInFlight();
          this.releaseOwnedMic();
          if (this.status() === 'loading' || this.status() === 'deferred') {
            this.status.set('idle');
          }
          return;
        }
        if (
          this.pendingSong &&
          this.loadedKey !== buildModeCacheKey(buildSongCacheKey(this.pendingSong), this.pendingMode)
        ) {
          void this.loadForSong(this.pendingSong, false, this.pendingMode);
        }
      });
    });

    // Manage mic ownership smoothly when playback starts/stops with Pitch Guide or Scoring enabled.
    effect(() => {
      const needed = this.isGuideNeeded();
      const playing = this.audioPlayer.isPlaying();
      untracked(() => {
        if (!needed) {
          this.releaseOwnedMic();
          return;
        }
        if (
          playing &&
          !this.micPitch.active() &&
          !this.micPitch.starting() &&
          this.micPitch.permissionState() !== 'denied'
        ) {
          this.micOwnedByPitchGuide = true;
          void this.micPitch.start();
        }
      });
    });
  }

  setMode(mode: PitchGuideMode): void {
    this.playbackSettings.setPitchGuideMode(mode);
  }

  cycleMode(): PitchGuideMode {
    return this.playbackSettings.cyclePitchGuideMode();
  }

  setRibbonScale(scale: number): void {
    const clamped = Math.round(Math.max(0.8, Math.min(1.6, Number.isFinite(scale) ? scale : 1)) * 10) / 10;
    if (typeof this.playbackSettings.setPitchGuideScale === 'function') {
      this.playbackSettings.setPitchGuideScale(clamped);
    } else {
      this.fallbackRibbonScale.set(clamped);
    }
  }

  setShowRibbonWords(show: boolean): void {
    if (typeof this.playbackSettings.setPitchGuideShowWords === 'function') {
      this.playbackSettings.setPitchGuideShowWords(show);
    } else {
      this.fallbackShowRibbonWords.set(Boolean(show));
    }
  }

  setFocusMode(focus: boolean): void {
    if (typeof this.playbackSettings.setPitchGuideFocusMode === 'function') {
      this.playbackSettings.setPitchGuideFocusMode(focus);
    } else {
      this.fallbackFocusMode.set(Boolean(focus));
    }
  }

  toggleFocusMode(): void {
    this.setFocusMode(!this.focusMode());
  }

  getCachedStemSplitHealth(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'> | null | undefined,
  ): StemSplitHealth | null {
    if (!song?.artist || !song.album || !song.title) return null;
    this.cacheRevision();
    const key = buildSongCacheKey(song);
    if (this.activeSongKey() === key) {
      return this.guide()?.payload.stem_split_health ?? null;
    }
    return this.cache.get(buildModeCacheKey(key, 'audio'))?.payload.stem_split_health ?? null;
  }

  isStemSplitHintVisibleForSong(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'> | null | undefined,
  ): boolean {
    if (!song?.artist || !song.album || !song.title) return false;
    const key = buildSongCacheKey(song);
    return shouldShowStemSplitHint(
      this.getCachedStemSplitHealth(song),
      key,
      this.dismissedStemHints(),
    );
  }

  dismissStemSplitHint(
    songOrKey?: Pick<SongManifest, 'artist' | 'album' | 'title'> | string | null,
  ): void {
    const key = this.resolveHintKey(songOrKey);
    if (!key) return;
    this.dismissedStemHints.update((cur) => {
      if (cur.has(key)) return cur;
      const next = new Set(cur);
      next.add(key);
      writeDismissedStemHints(next);
      return next;
    });
  }

  clearStemSplitHintDismissal(
    songOrKey: Pick<SongManifest, 'artist' | 'album' | 'title'> | string,
  ): void {
    const key = this.resolveHintKey(songOrKey);
    if (!key) return;
    this.dismissedStemHints.update((cur) => {
      if (!cur.has(key)) return cur;
      const next = new Set(cur);
      next.delete(key);
      writeDismissedStemHints(next);
      return next;
    });
  }

  keepBackingUnmutedForSong(
    songOrKey?: Pick<SongManifest, 'artist' | 'album' | 'title'> | string | null,
  ): void {
    this.audioPlayer.setBackingVocalsVolume?.(1);
    this.dismissStemSplitHint(songOrKey);
  }

  invalidateSong(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    reloadIfActive = true,
  ): void {
    const key = buildSongCacheKey(song);
    const deletedAudio = this.cache.delete(buildModeCacheKey(key, 'audio'));
    const deletedMidi = this.cache.delete(buildModeCacheKey(key, 'midi'));
    if (deletedAudio || deletedMidi) {
      this.cacheRevision.update((v) => v + 1);
    }
    this.clearStemSplitHintDismissal(key);
    const isActive =
      this.activeSongKey() === key ||
      this.loadedKey === buildModeCacheKey(key, 'audio') ||
      this.loadedKey === buildModeCacheKey(key, 'midi');
    if (isActive) {
      this.cancelInFlight();
      this.loadedKey = null;
      this.guide.set(null);
      this.status.set('idle');
      this.deferredRetryMs.set(null);
      if (reloadIfActive && this.isGuideNeeded()) {
        void this.loadForSong(song, true, this.pendingMode);
      }
    }
  }

  async loadForSong(
    song:
      | (Pick<SongManifest, 'artist' | 'album' | 'title'> & { is_midi_only?: boolean })
      | null,
    refresh = false,
    playbackMode: PlaybackSourceMode = 'audio',
  ): Promise<void> {
    if (!song || !song.artist || !song.album || !song.title) {
      this.pendingSong = null;
      this.pendingMode = 'audio';
      this.clear();
      return;
    }

    const effectiveMode: PlaybackSourceMode =
      song.is_midi_only || playbackMode === 'midi' ? 'midi' : 'audio';
    const key = buildSongCacheKey(song);
    const cacheKey = buildModeCacheKey(key, effectiveMode);
    const songChanged = this.activeSongKey() !== key;
    const modeChanged = this.pendingMode !== effectiveMode;
    this.pendingSong = {
      artist: song.artist,
      album: song.album,
      title: song.title,
      ...(song.is_midi_only !== undefined ? { is_midi_only: song.is_midi_only } : {}),
    };
    this.pendingMode = effectiveMode;
    this.activeSongKey.set(key);
    if (songChanged || modeChanged) {
      this.micPitch.resetPitchTrackingState?.();
    }

    if (!this.isGuideNeeded()) {
      // Zero network or mic overhead while disabled; remembered in `pendingSong` for instant wake-up.
      if (this.loadedKey !== cacheKey) {
        this.cancelInFlight();
        this.loadedKey = null;
        this.guide.set(null);
        this.status.set('idle');
      }
      return;
    }

    if (
      !refresh &&
      this.loadedKey === cacheKey &&
      this.guide() !== null &&
      this.status() === 'ready'
    ) {
      return;
    }

    if (!refresh) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        this.cancelInFlight();
        this.cache.delete(cacheKey);
        this.cache.set(cacheKey, cached);
        this.loadedKey = cacheKey;
        this.guide.set(cached);
        this.status.set('ready');
        this.deferredRetryMs.set(null);
        return;
      }
    }

    this.cancelInFlight();
    const seq = ++this.fetchSeq;
    const controller = new AbortController();
    this.abortController = controller;
    this.status.set('loading');
    this.deferredRetryMs.set(null);

    const params = new URLSearchParams();
    if (effectiveMode === 'midi') params.set('mode', 'midi');
    if (refresh) params.set('refresh', 'true');
    const qs = params.toString();
    const query = qs ? `?${qs}` : '';
    const url = `${API_URL}/api/songs/${encodeURIComponent(song.artist)}/${encodeURIComponent(song.album)}/${encodeURIComponent(song.title)}/pitch-guide${query}`;

    try {
      const res = await fetch(url, {
        cache: 'no-cache',
        signal: controller.signal,
      });
      if (seq !== this.fetchSeq || !this.isGuideNeeded()) return;

      if (res.status === 202) {
        let retryMs = DEFAULT_RETRY_AFTER_MS;
        const headerRetry = Number(res.headers?.get?.('Retry-After'));
        if (Number.isFinite(headerRetry) && headerRetry > 0) {
          retryMs = Math.round(headerRetry * 1000);
        }
        try {
          const body = (await res.json()) as Partial<PitchGuideDeferredResponse>;
          if (typeof body?.retry_after_ms === 'number' && Number.isFinite(body.retry_after_ms) && body.retry_after_ms > 0) {
            retryMs = Math.round(body.retry_after_ms);
          }
        } catch {
          // Use header/default retry interval.
        }
        if (seq !== this.fetchSeq || !this.isGuideNeeded()) return;
        this.loadedKey = null;
        this.guide.set(null);
        this.status.set('deferred');
        this.deferredRetryMs.set(retryMs);
        this.scheduleDeferredRetry(song, retryMs, seq, effectiveMode);
        return;
      }

      if (!res.ok) {
        this.loadedKey = null;
        this.guide.set(null);
        this.status.set('error');
        return;
      }

      const payload = (await res.json()) as PitchGuidePayload;
      if (seq !== this.fetchSeq || !this.isGuideNeeded()) return;

      const decoded = decodePitchGuide(payload);
      if (this.cache.size >= MAX_CACHED_GUIDES) {
        const oldest = this.cache.keys().next().value;
        if (oldest) this.cache.delete(oldest);
      }
      this.cache.set(cacheKey, decoded);
      this.cacheRevision.update((v) => v + 1);
      this.loadedKey = cacheKey;
      this.guide.set(decoded);
      this.status.set('ready');
      this.deferredRetryMs.set(null);
    } catch {
      if (controller.signal.aborted || seq !== this.fetchSeq) return;
      this.loadedKey = null;
      this.guide.set(null);
      this.status.set('error');
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  clear(): void {
    this.cancelInFlight();
    this.pendingSong = null;
    this.pendingMode = 'audio';
    this.loadedKey = null;
    this.activeSongKey.set('');
    this.guide.set(null);
    this.status.set('idle');
    this.deferredRetryMs.set(null);
    this.micPitch.resetPitchTrackingState?.();
    this.releaseOwnedMic();
  }

  private resolveHintKey(
    songOrKey?: Pick<SongManifest, 'artist' | 'album' | 'title'> | string | null,
  ): string {
    if (typeof songOrKey === 'string') return songOrKey;
    if (songOrKey?.artist && songOrKey.album && songOrKey.title) {
      return buildSongCacheKey(songOrKey);
    }
    return this.activeSongKey();
  }

  private scheduleDeferredRetry(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'> & { is_midi_only?: boolean },
    retryMs: number,
    seq: number,
    playbackMode: PlaybackSourceMode,
  ): void {
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (seq !== this.fetchSeq || !this.isGuideNeeded()) return;
      void this.loadForSong(song, false, playbackMode);
    }, retryMs);
  }

  private cancelInFlight(): void {
    this.fetchSeq++;
    this.clearRetryTimer();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private releaseOwnedMic(): void {
    if (!this.micOwnedByPitchGuide) return;
    this.micOwnedByPitchGuide = false;
    if (!this.micPitch.monitorEnabled() && this.melodyGuide.mode() !== 'auto') {
      this.micPitch.stop();
    }
  }
}
