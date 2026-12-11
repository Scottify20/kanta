import { inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import {
  AudioPlayerService,
  PlaybackSourceMode,
  StemSources,
} from '../../../core/audio/audio-player.service';
import { CatalogService, songCover } from '../../../core/catalog/catalog.service';
import { LyricsService } from '../../../core/api/lyrics.service';
import {
  MidiKaraokePlayerService,
  MidiPlaybackSource,
} from '../../../core/audio/midi-karaoke-player.service';
import { PartySessionService } from '../../../core/party/party-session.service';
import { findPlaybackStems } from '../../../core/playback/playback-actions.service';
import {
  SongManifest,
  SongsService,
  hasVocalRange,
  hasVocalStem,
  resolveMidiBandKeyCompensation,
  resolveSongMidiMelodyChannels,
  resolveSongMidiMutedChannels,
} from '../../../core/api/songs.service';
import { ToastService } from '../../../core/shell/toast.service';
import { preloadImage } from '../../../shared/util/image-preload';
import { sizedImageUrl } from '../../../shared/util/image-url';
import type { QueueItem } from '../../../core/catalog/queue.models';

interface PrewarmedManifestEntry {
  manifest: SongManifest;
  fetchedAt: number;
}

const PREWARM_MANIFEST_TTL_MS = 35_000;

function trackIdentity(track: Pick<QueueItem, 'artist' | 'album' | 'title'>): string {
  return `${track.artist}\u0000${track.album}\u0000${track.title}`;
}

/**
 * Handles manifest fetching, Up Next pre-warming, dual-mode playback preparation
 * (studio stems + SoundFont MIDI/KAR with persisted muted channels), automatic
 * vocal-range/key matching, and flicker-free timeline-matched lyrics loading.
 */
export class PlayerTrackLoader {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly midiPlayer = inject(MidiKaraokePlayerService);
  private readonly lyricsService = inject(LyricsService);
  private readonly songsService = inject(SongsService);
  private readonly library = inject(CatalogService);
  private readonly party = inject(PartySessionService);
  private readonly toast = inject(ToastService);

  private loadedAudioKey: string | null = null;
  private loadedMidiKey: string | null = null;
  private readonly prewarmedManifests = new Map<string, PrewarmedManifestEntry>();
  private readonly prewarmInflight = new Map<string, Promise<SongManifest | null>>();

  resetLoadedKey(): void {
    this.loadedAudioKey = null;
    this.loadedMidiKey = null;
  }

  markModeLoaded(manifest: SongManifest, mode: PlaybackSourceMode): void {
    if (mode === 'midi') {
      this.loadedMidiKey = `${manifest.artist}/${manifest.album}/${manifest.title}:midi:${manifest.midi_url ?? ''}`;
    } else {
      const stemSources = this.buildStemSources(manifest);
      this.loadedAudioKey = `${manifest.artist}/${manifest.album}/${manifest.title}:audio:${stemSources?.backing ? '3' : '2'}:${stemSources?.instruments?.length ?? 0}`;
    }
  }

  resolvePlaybackMode(
    manifest: SongManifest,
    preferred: PlaybackSourceMode | null = null,
  ): PlaybackSourceMode {
    const hasAudio = !!findPlaybackStems(manifest.stems);
    const hasMidi = !!(manifest.has_midi_karaoke && manifest.midi_url);
    if (manifest.is_midi_only || (!hasAudio && hasMidi)) return 'midi';
    if (preferred === 'midi' && hasMidi) return 'midi';
    return 'audio';
  }

  /**
   * Quietly pre-fetches the next queued song's manifest, cover, lyrics, and MIDI binary
   * during the Up Next window so track transitions feel instant even on slower storage.
   */
  prewarmNextTrack(track: QueueItem): void {
    if (track.status !== 'completed') return;
    const key = trackIdentity(track);
    const existing = this.prewarmedManifests.get(key);
    if (existing && performance.now() - existing.fetchedAt < PREWARM_MANIFEST_TTL_MS) {
      return;
    }
    if (this.prewarmInflight.has(key)) return;

    const req = firstValueFrom(
      this.songsService.getManifest(track.artist, track.album, track.title),
    )
      .then((manifest) => {
        this.prewarmedManifests.set(key, { manifest, fetchedAt: performance.now() });
        while (this.prewarmedManifests.size > 4) {
          const oldest = this.prewarmedManifests.keys().next().value;
          if (!oldest) break;
          this.prewarmedManifests.delete(oldest);
        }

        const rawCover = songCover(manifest);
        if (rawCover) {
          void preloadImage(sizedImageUrl(rawCover, 768));
        }

        const mode = this.resolvePlaybackMode(manifest);
        this.prewarmLyricsUrl(manifest, mode);

        const midiSource = this.buildMidiSource(manifest);
        if (midiSource) {
          this.midiPlayer.prewarmMidiSource(midiSource);
        }
        return manifest;
      })
      .catch(() => null)
      .finally(() => {
        this.prewarmInflight.delete(key);
      });

    this.prewarmInflight.set(key, req);
  }

  async fetchManifest(
    track: QueueItem,
    isCurrent: () => boolean,
    onError: (message: string) => void,
  ): Promise<SongManifest | null> {
    const key = trackIdentity(track);
    const cached = this.prewarmedManifests.get(key);
    if (cached) {
      this.prewarmedManifests.delete(key);
      if (performance.now() - cached.fetchedAt < PREWARM_MANIFEST_TTL_MS) {
        if (!isCurrent()) return null;
        this.resetLoadedKey();
        return cached.manifest;
      }
    }

    try {
      const inflight = this.prewarmInflight.get(key);
      const manifest =
        (inflight ? await inflight : null) ??
        (await firstValueFrom(
          this.songsService.getManifest(track.artist, track.album, track.title),
        ));
      this.prewarmedManifests.delete(key);
      if (!isCurrent()) return null;
      this.resetLoadedKey();
      return manifest;
    } catch (error) {
      if (isCurrent()) {
        onError(error instanceof Error ? error.message : 'Could not load this song.');
      }
      return null;
    }
  }

  async ensureFullManifest(manifest: SongManifest): Promise<SongManifest> {
    const needsTimeMap =
      manifest.has_midi_karaoke &&
      !manifest.is_midi_only &&
      manifest.midi_alignment &&
      !manifest.midi_alignment.time_map;
    if (!needsTimeMap) return manifest;
    try {
      return await firstValueFrom(
        this.songsService.getManifest(manifest.artist, manifest.album, manifest.title),
      );
    } catch {
      return manifest;
    }
  }

  prewarmLyricsUrl(song: SongManifest, mode: PlaybackSourceMode): void {
    const url = this.resolveLyricsUrl(song, mode)?.url;
    if (!url) return;
    void fetch(url).catch(() => undefined);
  }

  async preparePlayback(
    manifest: SongManifest,
    mode: PlaybackSourceMode,
    taskId: string | null,
    isCurrent: () => boolean,
    onError: (message: string) => void,
    onVocalRangeUpdated: (updated: SongManifest) => void,
    applyAutoKey = true,
  ): Promise<boolean> {
    const resumeContext = this.audioPlayer.resumeAudioContext();
    const stemSources = this.buildStemSources(manifest);
    const midiSource = this.buildMidiSource(manifest);

    this.audioPlayer.registerHybridSources(stemSources, midiSource);

    if (mode === 'midi') {
      const midiUrl = midiSource?.midiUrl ?? null;
      const currentKey = `${manifest.artist}/${manifest.album}/${manifest.title}:midi:${midiUrl ?? ''}`;
      if (this.loadedMidiKey !== currentKey || !this.audioPlayer.hasLoadedMidi(midiUrl ?? '')) {
        if (!midiSource) {
          const message = 'No playable MIDI / KAR file is attached to this song.';
          onError(message);
          this.toast.error(message);
          return false;
        }
        await resumeContext;
        if (!isCurrent()) return false;

        const preserveStems = !!this.loadedAudioKey && this.audioPlayer.hasStems;
        await this.audioPlayer.loadMidiKaraoke(midiSource, preserveStems);
        if (!isCurrent()) return false;

        this.loadedMidiKey = currentKey;
        if (applyAutoKey) {
          await this.applyAutomaticSongKey(manifest, taskId, onError, onVocalRangeUpdated);
        }
        return isCurrent();
      }
      await resumeContext;
      return isCurrent();
    }

    const currentKey = `${manifest.artist}/${manifest.album}/${manifest.title}:audio:${stemSources?.backing ? '3' : '2'}`;
    if (
      this.loadedAudioKey !== currentKey ||
      !stemSources ||
      !this.audioPlayer.hasLoadedSources(stemSources)
    ) {
      if (!stemSources) {
        const message = 'This song is missing playback stems. Reprocess it before playing.';
        onError(message);
        this.toast.error(message);
        return false;
      }
      await resumeContext;
      if (!isCurrent()) return false;

      const preserveMidi =
        !!this.loadedMidiKey &&
        !!midiSource &&
        this.audioPlayer.hasLoadedMidi(midiSource.midiUrl);
      await this.audioPlayer.loadStems(stemSources, preserveMidi);
      if (!isCurrent()) return false;

      this.loadedAudioKey = currentKey;
      if (applyAutoKey) {
        await this.applyAutomaticSongKey(manifest, taskId, onError, onVocalRangeUpdated);
      }
      return isCurrent();
    }

    await resumeContext;
    return isCurrent();
  }

  async loadLyrics(
    song: SongManifest,
    mode: PlaybackSourceMode,
    getCurrentManifest: () => SongManifest | null,
    onUpgraded: (manifest: SongManifest) => void,
    upgrade = true,
    preserveExisting = false,
  ): Promise<void> {
    if (!preserveExisting) {
      this.lyricsService.lyrics.set(null);
      this.lyricsService.lyricsLevel.set('none');
    }

    const resolved = this.resolveLyricsUrl(song, mode);
    if (resolved) {
      await this.lyricsService.loadStoredLyrics(resolved.url, resolved.level, preserveExisting);
      if (resolved.level === 'word') return;
    } else if (!preserveExisting) {
      this.lyricsService.lyrics.set(null);
      this.lyricsService.lyricsLevel.set('none');
    }

    if (upgrade && mode === 'audio' && !song.is_midi_only) {
      void this.upgradeLyrics(song, getCurrentManifest, onUpgraded);
    }
  }

  private resolveLyricsUrl(
    song: SongManifest,
    mode: PlaybackSourceMode,
  ): { url: string; level: 'word' | 'line' } | null {
    if (mode === 'midi' && song.midi_lyrics_url) {
      return { url: song.midi_lyrics_url, level: 'word' };
    }
    const wordLyrics = song.lyrics.find(
      (file) => file.level === 'word' || (!file.level && file.name.toLowerCase().endsWith('.ttml')),
    );
    if (wordLyrics) return { url: wordLyrics.url, level: 'word' };

    const lineLyrics = song.lyrics.find(
      (file) => file.level === 'line' || file.name.toLowerCase().endsWith('.lrc'),
    );
    if (lineLyrics) return { url: lineLyrics.url, level: 'line' };
    return null;
  }

  private buildStemSources(manifest: SongManifest): StemSources | null {
    const stems = findPlaybackStems(manifest.stems);
    if (!stems) return null;
    return {
      vocals: stems.vocals.url,
      backing: stems.backing?.url ?? null,
      instrumental: stems.instrumental.url,
      instruments: stems.instruments.map((inst) => ({
        id: inst.id,
        label: inst.label,
        url: inst.file.url,
      })),
      master: manifest.master,
      formantBaseHz: manifest.formant_base_hz,
      vocalGender: manifest.vocal_gender,
      replayGain: {
        trackGain: manifest.replaygain_track_gain,
        trackPeak: manifest.replaygain_track_peak,
        albumGain: manifest.replaygain_album_gain,
        albumPeak: manifest.replaygain_album_peak,
      },
    };
  }

  private buildMidiSource(manifest: SongManifest): MidiPlaybackSource | null {
    if (!manifest.has_midi_karaoke || !manifest.midi_url) return null;
    const keyComp = resolveMidiBandKeyCompensation(manifest.midi_alignment);
    const melodyChannels = resolveSongMidiMelodyChannels(manifest);
    const mutedChannels = resolveSongMidiMutedChannels(manifest);
    return {
      midiUrl: manifest.midi_url,
      melodyChannel: manifest.midi_melody_channel ?? melodyChannels[0] ?? null,
      melodyChannels,
      mutedChannels,
      fallbackDuration: manifest.midi_duration_seconds ?? manifest.duration_seconds ?? null,
      keyCompensationSemitones: keyComp,
    };
  }

  private async upgradeLyrics(
    song: SongManifest,
    getCurrentManifest: () => SongManifest | null,
    onUpgraded: (manifest: SongManifest) => void,
  ): Promise<void> {
    try {
      const result = await firstValueFrom(this.songsService.autoFetchLyrics(song));
      if (!result.changed && result.lyrics_level === this.lyricsService.lyricsLevel()) return;
      const manifest = await firstValueFrom(
        this.songsService.getManifest(song.artist, song.album, song.title),
      );
      const current = getCurrentManifest();
      if (
        !current ||
        current.artist !== song.artist ||
        current.album !== song.album ||
        current.title !== song.title
      ) {
        return;
      }
      onUpgraded(manifest);
      await this.loadLyrics(manifest, 'audio', getCurrentManifest, onUpgraded, false, true);
    } catch {
      // Lyrics upgrades are best-effort.
    }
  }

  private async applyAutomaticSongKey(
    song: SongManifest,
    taskId: string | null,
    onError: (message: string) => void,
    onVocalRangeUpdated: (updated: SongManifest) => void,
  ): Promise<void> {
    if (!hasVocalRange(song) && hasVocalStem(song)) {
      void this.library
        .requestVocalRangeAnalysis(song)
        .then(async (updated) => {
          if (!updated) return;
          onVocalRangeUpdated(updated);
          if (this.party.autoAdjustKey()) {
            if (taskId) await this.party.applyQueueItemKey(updated, taskId);
            else await this.party.applyActiveKeyToPlayback();
          }
        })
        .catch((error: unknown) => {
          console.error('Could not update the current song vocal range:', error);
        });
    }
    try {
      if (this.party.autoAdjustKey()) {
        if (taskId) await this.party.applyQueueItemKey(song, taskId);
        else await this.party.applyActiveKeyToPlayback();
      }
    } catch (error) {
      console.error('Could not apply the singer key for this song:', error);
      onError('Could not automatically match the key.');
    }
  }
}