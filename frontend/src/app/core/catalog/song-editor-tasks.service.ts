import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { ArtistInfoService } from '../api/artist-info.service';
import { AudioPlayerService } from '../audio/audio-player.service';
import { CatalogToolsService } from './catalog-tools.service';
import { EntryActionsService } from './entry-actions.service';
import { LayoutService } from '../shell/layout.service';
import {
  CatalogService,
  SongRef,
  songCover,
  songKey,
} from './catalog.service';
import { MelodyGuideSynthService } from '../audio/melody-guide-synth.service';
import { PitchGuideService } from '../audio/pitch-guide.service';
import { VoiceFxEngineService } from '../audio/voice-fx-engine.service';
import { PlaylistsService } from '../api/playlists.service';
import {
  BatchEditProgressEvent,
  BatchSongMetadataEditResult,
  LyricsAutoSyncResult,
  MelodyUploadResult,
  MidiLyricsReconcileResult,
  PromoteSingleMidiResult,
  SongManifest,
  SongMetadataUpdate,
  SongsService,
  resolveMidiBandKeyCompensation,
  songTitle,
} from '../api/songs.service';
import { ToastService } from '../shell/toast.service';
import { sizedImageUrl } from '../../shared/util/image-url';

export type SongEditorTabId = 'details' | 'cover' | 'lyrics' | 'audio' | 'info';

export type SongTaskKind =
  | 'vocal-range'
  | 'analyze-all'
  | 'karaoke-split'
  | 'swap-vocals'
  | 'musical-key'
  | 'bpm'
  | 'replaygain'
  | 'midi-upload'
  | 'midi-layers'
  | 'midi-detach'
  | 'melody-clear'
  | 'lyrics-sync'
  | 'lyrics-reflow'
  | 'lyrics-write'
  | 'cover'
  | 'promote-midi';

export interface SongTaskCompletion {
  seq: number;
  previousKey: string;
  updated: SongManifest;
  syncFields: string[];
  reloadMelody: boolean;
}

export interface BatchEditJobState {
  running: boolean;
  progress: BatchEditProgressEvent | null;
}

const DELAYED_LOADING_TOAST_MS = 450;
const REPLAYGAIN_SYNC_FIELDS = [
  'replaygain_track_gain',
  'replaygain_track_peak',
  'replaygain_album_gain',
  'replaygain_album_peak',
];

function formatToneLabel(hz?: number | null): string | null {
  if (typeof hz !== 'number' || !Number.isFinite(hz) || hz < 900 || hz > 2400) return null;
  if (hz < 1480) return 'Warm tone';
  if (hz > 1660) return 'Bright tone';
  return 'Balanced tone';
}

function extractError(err: unknown, fallback: string): string {
  if (err instanceof HttpErrorResponse) {
    return err.error?.detail || err.message || fallback;
  }
  return err instanceof Error ? err.message : fallback;
}

function coverThumb(song: SongManifest): string[] | undefined {
  const raw = songCover(song);
  const url = raw ? sizedImageUrl(raw, 128) : null;
  return url ? [url] : undefined;
}

/**
 * Root-scoped coordinator for background-safe Metadata Editor operations.
 * Keeps long-running single-song and batch jobs alive after the Metadata Editor closes,
 * syncs Library / Now Playing / Playlists automatically, and consolidates progress into
 * single-slot Dynamic Island toasts with contextual actions.
 */
@Injectable({ providedIn: 'root' })
export class SongEditorTasksService {
  private readonly songsService = inject(SongsService);
  private readonly library = inject(CatalogService);
  private readonly playlists = inject(PlaylistsService);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly melodySynth = inject(MelodyGuideSynthService);
  private readonly pitchGuide = inject(PitchGuideService);
  private readonly voiceFx = inject(VoiceFxEngineService);
  private readonly layout = inject(LayoutService);
  private readonly artistInfo = inject(ArtistInfoService);
  private readonly entryActions = inject(EntryActionsService);
  private readonly catalogTools = inject(CatalogToolsService);
  private readonly toast = inject(ToastService);

  private readonly pendingInitialTabSignal = signal<SongEditorTabId | null>(null);
  private readonly activeSongTasks = signal<ReadonlyMap<string, ReadonlySet<SongTaskKind>>>(
    new Map(),
  );
  private readonly activeArtistPhotoTasks = signal<ReadonlySet<string>>(new Set());

  readonly batchEditState = signal<BatchEditJobState>({ running: false, progress: null });
  readonly lastSongUpdate = signal<SongTaskCompletion | null>(null);

  private updateSeq = 0;
  private batchToastDetached = false;

  requestInitialTab(tab: SongEditorTabId): void {
    this.pendingInitialTabSignal.set(tab);
  }

  consumeInitialTab(): SongEditorTabId | null {
    const tab = this.pendingInitialTabSignal();
    if (tab !== null) this.pendingInitialTabSignal.set(null);
    return tab;
  }

  isTaskRunning(song: SongRef | null | undefined, kind: SongTaskKind): boolean {
    if (!song) return false;
    return this.activeSongTasks().get(songKey(song))?.has(kind) === true;
  }

  hasAnyTaskRunning(song: SongRef | null | undefined, kinds?: readonly SongTaskKind[]): boolean {
    if (!song) return false;
    const set = this.activeSongTasks().get(songKey(song));
    if (!set || set.size === 0) return false;
    if (!kinds) return true;
    return kinds.some((k) => set.has(k));
  }

  isArtistPhotoBusy(artist: string): boolean {
    const norm = artist.trim().toLowerCase();
    return Boolean(norm && this.activeArtistPhotoTasks().has(norm));
  }

  /** Called when the user closes the Metadata Editor while a batch edit is still running. */
  detachBatchProgressToToast(): void {
    const state = this.batchEditState();
    if (!state.running) return;
    this.batchToastDetached = true;
    const prog = state.progress;
    this.toast.notify({
      slotKey: 'editor-batch-save',
      kind: 'info',
      eyebrow: 'Batch metadata',
      message: prog
        ? `Updating ${prog.processed}/${prog.total} songs (${prog.progress}%)`
        : 'Updating selected songs…',
      detail: prog?.current_title || 'Running in background…',
      icon: 'sliders',
      loading: true,
      durationMs: null,
    });
  }

  // ---------------------------------------------------------------------------
  // Audio & Vocal Analysis
  // ---------------------------------------------------------------------------

  clearBatchProgress(): void {
    if (!this.batchEditState().running) {
      this.batchEditState.set({ running: false, progress: null });
    }
  }

  async analyzeAllAudio(song: SongManifest): Promise<SongManifest | null> {
    const key = songKey(song);
    if (this.isTaskRunning(song, 'analyze-all')) return null;

    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);
    const isMidi = song.is_midi_only === true;

    this.markTask(key, 'analyze-all', true);
    this.toast.notify({
      slotKey,
      kind: 'info',
      eyebrow: isMidi ? 'Vocal analysis' : 'Full audio analysis',
      message: title,
      detail: isMidi
        ? 'Analyzing MIDI vocal range…'
        : 'Analyzing key, BPM, vocal range & FX, and ReplayGain…',
      covers,
      icon: covers ? undefined : 'sparkles',
      loading: true,
      durationMs: null,
    });

    try {
      const updated = await this.songsService.analyzeSongAudio(song, {
        vocal_range: true,
        musical_key: !isMidi,
        bpm: !isMidi,
        replaygain: !isMidi,
      });
      this.commitSongUpdate(
        song,
        updated,
        isMidi ? [] : ['musical_key', 'bpm', ...REPLAYGAIN_SYNC_FIELDS],
        false,
      );
      this.pitchGuide.invalidateSong(updated, true);
      this.voiceFx.invalidateSongProfile(updated, true);

      const summaryParts: string[] = [];
      if (updated.musical_key) summaryParts.push(updated.musical_key);
      if (updated.bpm) summaryParts.push(`${Math.round(updated.bpm)} BPM`);
      if (updated.vocal_min_note && updated.vocal_max_note) {
        summaryParts.push(`${updated.vocal_min_note}–${updated.vocal_max_note}`);
      }
      if (updated.replaygain_track_gain != null) {
        const rg = Number(updated.replaygain_track_gain);
        if (Number.isFinite(rg)) summaryParts.push(`${rg > 0 ? '+' : ''}${rg.toFixed(1)} dB`);
      }

      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Audio analysis complete',
        message: songTitle(updated),
        detail: summaryParts.join(' · ') || 'Audio metadata updated',
        covers: coverThumb(updated) ?? covers,
        icon: coverThumb(updated) || covers ? undefined : 'sparkles',
        loading: false,
        durationMs: 5000,
        actions: this.viewActionIfClosed(updated, 'audio'),
      });
      return updated;
    } catch (err) {
      const msg = extractError(err, 'Full audio analysis failed.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Analysis failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 6500,
      });
      throw err;
    } finally {
      this.markTask(key, 'analyze-all', false);
    }
  }

  async analyzeVocalRange(song: SongManifest): Promise<SongManifest | null> {
    const key = songKey(song);
    if (this.isTaskRunning(song, 'vocal-range')) return null;

    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'vocal-range', true);
    this.toast.notify({
      slotKey,
      kind: 'info',
      eyebrow: 'Vocal analysis',
      message: title,
      detail: 'Analyzing vocal range, tone & FX…',
      covers,
      icon: covers ? undefined : 'mic',
      loading: true,
      durationMs: null,
    });

    try {
      const updated = await this.songsService.analyzeSongVocalRange(song, true);
      if (!updated) {
        this.toast.dismissSlot(slotKey);
        return null;
      }
      this.commitSongUpdate(song, updated, [], false);
      this.pitchGuide.invalidateSong(updated, true);
      this.voiceFx.invalidateSongProfile(updated, true);

      const summaryParts: string[] = [];
      if (updated.vocal_voice_type) summaryParts.push(updated.vocal_voice_type);
      if (updated.vocal_min_note && updated.vocal_max_note) {
        summaryParts.push(`${updated.vocal_min_note}–${updated.vocal_max_note}`);
      }
      const tone = formatToneLabel(updated.vocal_formant_hz);
      if (tone) summaryParts.push(tone);

      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Vocal analysis complete',
        message: songTitle(updated),
        detail: summaryParts.join(' · ') || 'Vocal range & FX profile updated',
        covers: coverThumb(updated) ?? covers,
        icon: coverThumb(updated) || covers ? undefined : 'mic',
        loading: false,
        durationMs: 4800,
        actions: this.viewActionIfClosed(updated, 'audio'),
      });
      return updated;
    } catch (err) {
      const msg = extractError(err, 'Vocal range analysis failed.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Vocal analysis failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 6500,
        actions: [
          {
            label: 'Retry',
            variant: 'primary',
            dismissOnClick: true,
            onClick: () => void this.analyzeVocalRange(song),
          },
        ],
      });
      throw err;
    } finally {
      this.markTask(key, 'vocal-range', false);
    }
  }

  async splitKaraokeStems(song: SongManifest): Promise<SongManifest> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'karaoke-split', true);
    try {
      // Queue-only: upgrade_song_karaoke_stems already runs vocal analysis on the new lead stem.
      const res = await this.songsService.analyzeSongAudioDetailed(song, {
        vocal_range: false,
        musical_key: false,
        bpm: false,
        replaygain: false,
        save_karaoke_stems: true,
      });
      const updated = res.song;
      this.commitSongUpdate(song, updated, [], false);
      this.toast.notify({
        slotKey,
        kind: 'info',
        eyebrow: 'Processing Queue',
        message: title,
        detail: res.upgrade_already_queued
          ? 'Already queued for Lead & Backing 3-stem split'
          : 'Queued Lead & Backing 3-stem split',
        covers: coverThumb(updated) ?? covers,
        icon: coverThumb(updated) || covers ? undefined : 'sparkles',
        durationMs: 5200,
        actions: [
          {
            label: 'Open queue',
            variant: 'primary',
            dismissOnClick: true,
            onClick: () => this.layout.openQueue(true, 'processing'),
          },
        ],
      });
      return updated;
    } catch (err) {
      const msg = extractError(err, 'Could not queue lead & backing vocal split.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: '3-stem split failed',
        message: title,
        detail: msg,
        covers,
        durationMs: 6000,
      });
      throw err;
    } finally {
      this.markTask(key, 'karaoke-split', false);
    }
  }

  async swapVocalStems(song: SongManifest): Promise<SongManifest | null> {
    const key = songKey(song);
    if (this.isTaskRunning(song, 'swap-vocals')) return null;

    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'swap-vocals', true);
    try {
      const res = await firstValueFrom(this.songsService.swapSongVocalStems(song));
      const updated =
        res.song ??
        (await firstValueFrom(
          this.songsService.getManifest(song.artist, song.album, song.title),
        ));
      this.commitSongUpdate(song, updated, [], false);
      this.pitchGuide.invalidateSong?.(updated, true);
      this.voiceFx.invalidateSongProfile(updated, true);
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Vocal stems swapped',
        message: songTitle(updated),
        detail: 'Lead & Backing vocal files reversed',
        covers: coverThumb(updated) ?? covers,
        durationMs: 4800,
        actions: [
          {
            label: 'Swap back',
            dismissOnClick: true,
            onClick: () => void this.swapVocalStems(updated),
          },
        ],
      });
      return updated;
    } catch (err) {
      const msg = extractError(err, 'Could not swap lead and backing vocal stems.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Swap failed',
        message: title,
        detail: msg,
        covers,
        durationMs: 5500,
      });
      throw err;
    } finally {
      this.markTask(key, 'swap-vocals', false);
    }
  }

  async analyzeMusicalKey(song: SongManifest): Promise<SongManifest> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'musical-key', true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'Key detection',
      message: title,
      detail: 'Analyzing musical key…',
      covers,
      icon: covers ? undefined : 'sparkles',
    });

    try {
      const updated = await this.songsService.analyzeSongMusicalKey(song);
      clearTimeout(loadTimer);
      this.commitSongUpdate(song, updated, ['musical_key'], false);
      this.pitchGuide.invalidateSong(updated, true);
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Musical key detected',
        message: songTitle(updated),
        detail: updated.musical_key ? `Key: ${updated.musical_key}` : 'Could not determine key',
        covers: coverThumb(updated) ?? covers,
        loading: false,
        durationMs: 4000,
        actions: this.viewActionIfClosed(updated, 'audio'),
      });
      return updated;
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'Key analysis failed.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Key detection failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 5500,
      });
      throw err;
    } finally {
      this.markTask(key, 'musical-key', false);
    }
  }

  async analyzeBpm(song: SongManifest): Promise<SongManifest> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'bpm', true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'Tempo detection',
      message: title,
      detail: 'Analyzing BPM…',
      covers,
      icon: covers ? undefined : 'sparkles',
    });

    try {
      const updated = await this.songsService.analyzeSongAudio(song, {
        vocal_range: false,
        musical_key: false,
        bpm: true,
        replaygain: false,
      });
      clearTimeout(loadTimer);
      this.commitSongUpdate(song, updated, ['bpm'], false);
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Tempo detected',
        message: songTitle(updated),
        detail: updated.bpm ? `${Math.round(updated.bpm)} BPM` : 'BPM analyzed',
        covers: coverThumb(updated) ?? covers,
        loading: false,
        durationMs: 4000,
        actions: this.viewActionIfClosed(updated, 'audio'),
      });
      return updated;
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'BPM analysis failed.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'BPM detection failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 5500,
      });
      throw err;
    } finally {
      this.markTask(key, 'bpm', false);
    }
  }

  async analyzeReplayGain(song: SongManifest): Promise<SongManifest> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'replaygain', true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'ReplayGain',
      message: title,
      detail: 'Measuring integrated LUFS & peak…',
      covers,
      icon: covers ? undefined : 'sliders',
    });

    try {
      const measured = await firstValueFrom(this.songsService.analyzeSongReplayGain(song));
      const fresh = await firstValueFrom(
        this.songsService.getManifest(song.artist, song.album, song.title),
      );
      clearTimeout(loadTimer);
      this.commitSongUpdate(song, fresh, REPLAYGAIN_SYNC_FIELDS, false);

      const gain = measured.replaygain_track_gain;
      const peak = measured.replaygain_track_peak;
      const detailParts: string[] = [];
      if (gain != null && gain !== '') {
        const num = Number(gain);
        detailParts.push(
          Number.isFinite(num) ? `Track ${num > 0 ? '+' : ''}${num.toFixed(2)} dB` : `Track ${gain}`,
        );
      }
      if (peak != null && peak !== '') {
        const num = Number(peak);
        detailParts.push(Number.isFinite(num) ? `Peak ${num.toFixed(3)}` : `Peak ${peak}`);
      }

      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'ReplayGain updated',
        message: songTitle(fresh),
        detail: detailParts.join(' · ') || 'Loudness leveled to -18 LUFS',
        covers: coverThumb(fresh) ?? covers,
        loading: false,
        durationMs: 4400,
        actions: this.viewActionIfClosed(fresh, 'audio'),
      });
      return fresh;
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'ReplayGain analysis failed.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'ReplayGain failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 5500,
      });
      throw err;
    } finally {
      this.markTask(key, 'replaygain', false);
    }
  }

  // ---------------------------------------------------------------------------
  // MIDI / KAR & Melody Guide
  // ---------------------------------------------------------------------------

  async uploadMelodyGuide(song: SongManifest, file: File): Promise<{
    res: MelodyUploadResult;
    updated: SongManifest;
  }> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'midi-upload', true);
    this.toast.notify({
      slotKey,
      kind: 'info',
      eyebrow: 'MIDI / KAR import',
      message: title,
      detail: `Aligning ${file.name}…`,
      covers,
      loading: true,
      durationMs: null,
    });

    try {
      const res = await firstValueFrom(this.songsService.uploadSongMelodyGuide(song, file));
      const updated =
        res.song ??
        (await firstValueFrom(
          this.songsService.getManifest(song.artist, song.album, song.title),
        ));
      this.commitSongUpdate(song, updated, [], true);

      let detail: string;
      let kind: 'success' | 'info' = 'success';
      if (res.note_count > 0 && res.alignment && res.alignment.method !== 'none') {
        const pct = Math.round((res.alignment.confidence ?? 0) * 100);
        const shift = resolveMidiBandKeyCompensation(res.alignment);
        const shiftLabel = shift === 0 ? '0 st' : `${shift > 0 ? '+' : ''}${shift} st`;
        const layerCount = res.melody_channels?.length ?? 1;
        const layerNote = layerCount > 1 ? ` · ${layerCount} layers` : '';
        detail = `${res.note_count} notes${layerNote} · ${pct}% aligned · ${shiftLabel}`;
      } else if (res.note_count > 0) {
        detail = `${res.note_count} melody notes extracted`;
      } else {
        kind = 'info';
        detail = 'Attached for playback (no monophonic melody detected)';
      }

      this.toast.notify({
        slotKey,
        kind,
        eyebrow: 'MIDI / KAR attached',
        message: songTitle(updated),
        detail,
        covers: coverThumb(updated) ?? covers,
        loading: false,
        durationMs: 4800,
        actions: this.viewActionIfClosed(updated, 'audio'),
      });
      return { res, updated };
    } catch (err) {
      const msg = extractError(err, 'Could not import MIDI / KAR file.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'MIDI import failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 6000,
      });
      throw err;
    } finally {
      this.markTask(key, 'midi-upload', false);
    }
  }

  async selectMidiTracks(
    song: SongManifest,
    options: Parameters<SongsService['selectSongMidiTrack']>[1],
    summaryText: string,
    reloadMelody: boolean,
  ): Promise<SongManifest> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'midi-layers', true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'MIDI layers',
      message: title,
      detail: 'Updating MIDI channels & melody…',
      covers,
    });

    try {
      const res = await firstValueFrom(this.songsService.selectSongMidiTrack(song, options));
      const updated =
        res.song ??
        (await firstValueFrom(
          this.songsService.getManifest(song.artist, song.album, song.title),
        ));
      clearTimeout(loadTimer);
      this.commitSongUpdate(song, updated, [], reloadMelody);
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'MIDI layers saved',
        message: songTitle(updated),
        detail: summaryText,
        covers: coverThumb(updated) ?? covers,
        loading: false,
        durationMs: 3800,
        actions: this.viewActionIfClosed(updated, 'audio'),
      });
      return updated;
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'Could not update MIDI layers.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'MIDI update failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 5500,
      });
      throw err;
    } finally {
      this.markTask(key, 'midi-layers', false);
    }
  }

  async detachMidiKaraoke(song: SongManifest): Promise<SongManifest> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const covers = coverThumb(song);
    this.markTask(key, 'midi-detach', true);
    try {
      const res = await firstValueFrom(this.songsService.deleteSongMidiKaraoke(song));
      const updated =
        res.song ??
        (await firstValueFrom(
          this.songsService.getManifest(song.artist, song.album, song.title),
        ));
      this.commitSongUpdate(song, updated, [], true);
      this.toast.notify({
        slotKey,
        kind: 'info',
        compact: true,
        message: `Detached MIDI from ${songTitle(updated)}`,
        covers: coverThumb(updated) ?? covers,
        durationMs: 3200,
      });
      return updated;
    } finally {
      this.markTask(key, 'midi-detach', false);
    }
  }

  async removeMelodyGuide(song: SongManifest): Promise<SongManifest> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const covers = coverThumb(song);
    this.markTask(key, 'melody-clear', true);
    try {
      const res = await firstValueFrom(this.songsService.deleteSongMelodyGuide(song));
      const updated =
        res.song ??
        (await firstValueFrom(
          this.songsService.getManifest(song.artist, song.album, song.title),
        ));
      this.commitSongUpdate(song, updated, [], true);
      this.toast.notify({
        slotKey,
        kind: 'info',
        compact: true,
        message: `Cleared melody guide for ${songTitle(updated)}`,
        covers: coverThumb(updated) ?? covers,
        durationMs: 3000,
      });
      return updated;
    } finally {
      this.markTask(key, 'melody-clear', false);
    }
  }

  async promoteMidiToStudio(
    song: SongManifest,
    target: { artist: string; album: string; title: string; display_title: string },
    overwrite: boolean,
  ): Promise<PromoteSingleMidiResult> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    this.markTask(key, 'promote-midi', true);
    this.toast.notify({
      slotKey,
      kind: 'info',
      eyebrow: 'Merging MIDI',
      message: target.display_title,
      detail: 'Aligning MIDI into studio track…',
      loading: true,
      durationMs: null,
    });
    try {
      const res = await firstValueFrom(
        this.songsService.promoteSingleMidi(
          { artist: song.artist, album: song.album, title: song.title },
          { artist: target.artist, album: target.album, title: target.title },
          overwrite,
        ),
      );
      if (res.song) {
        this.library.promoteSongCleanup(
          { artist: song.artist, album: song.album, title: song.title },
          res.song,
        );
        this.playlists.refresh();
        this.toast.notify({
          slotKey,
          kind: 'success',
          eyebrow: 'Merged into studio track',
          message: songTitle(res.song),
          detail: 'MIDI Karaoke & studio stems are now linked as Hybrid',
          covers: coverThumb(res.song),
          loading: false,
          durationMs: 4800,
          actions: this.viewActionIfClosed(res.song, 'audio'),
        });
      } else {
        this.toast.dismissSlot(slotKey);
      }
      return res;
    } catch (err) {
      const msg = extractError(err, 'Could not merge MIDI into studio track.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Merge failed',
        message: target.display_title,
        detail: msg,
        loading: false,
        durationMs: 6000,
      });
      throw err;
    } finally {
      this.markTask(key, 'promote-midi', false);
    }
  }

  // ---------------------------------------------------------------------------
  // Lyrics Sync, Reflow & Replacement
  // ---------------------------------------------------------------------------

  async autoSyncLyrics(song: SongManifest): Promise<LyricsAutoSyncResult> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);

    this.markTask(key, 'lyrics-sync', true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'Lyrics auto-sync',
      message: title,
      detail: 'Aligning lyrics against isolated vocal stem…',
      covers,
      icon: covers ? undefined : 'sparkles',
    });

    try {
      const res = await firstValueFrom(
        this.songsService.autoSyncLyrics(song, { apply: true, force: true }),
      );
      clearTimeout(loadTimer);
      const updated = res.song ?? null;
      if (res.applied && updated) {
        this.commitSongUpdate(song, updated, [], false);
        const sec = (res.offset_ms / 1000).toFixed(2);
        const sign = res.offset_ms > 0 ? '+' : '';
        const conf = Math.round((res.confidence ?? 0) * 100);
        this.toast.notify({
          slotKey,
          kind: 'success',
          eyebrow: 'Lyrics synced',
          message: songTitle(updated),
          detail: `Offset ${sign}${sec}s · ${conf}% confidence`,
          covers: coverThumb(updated) ?? covers,
          loading: false,
          durationMs: 4500,
          actions: this.viewActionIfClosed(updated, 'lyrics'),
        });
      } else {
        this.toast.notify({
          slotKey,
          kind: 'info',
          eyebrow: 'Lyrics timing',
          message: title,
          detail: res.reason || 'Timing is already aligned',
          covers,
          loading: false,
          durationMs: 3600,
        });
      }
      return res;
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'Could not auto-sync lyrics.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Lyrics sync failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 5500,
      });
      throw err;
    } finally {
      this.markTask(key, 'lyrics-sync', false);
    }
  }

  async reconcileMidiLyrics(song: SongManifest): Promise<MidiLyricsReconcileResult> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);
    const covers = coverThumb(song);
    const isMidiOnly = song.is_midi_only === true;

    this.markTask(key, 'lyrics-reflow', true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: isMidiOnly ? 'MIDI lyrics reflow' : 'MIDI lyrics alignment',
      message: title,
      detail: 'Matching against TTML/LRC lyrics…',
      covers,
      icon: covers ? undefined : 'sparkles',
    });

    try {
      const res = await firstValueFrom(this.songsService.reconcileSongMidiLyrics(song));
      clearTimeout(loadTimer);
      const updated = res.song ?? null;
      if (updated) {
        this.commitSongUpdate(song, updated, [], false);
      }

      if (res.updated || res.upgraded_studio) {
        this.toast.notify({
          slotKey,
          kind: 'success',
          eyebrow: isMidiOnly ? 'MIDI lyrics reflowed' : 'MIDI lyrics aligned',
          message: updated ? songTitle(updated) : title,
          detail: isMidiOnly
            ? 'Updated line breaks & wording while keeping exact MIDI timing'
            : 'Synced MIDI lyrics timeline with studio TTML/LRC',
          covers: (updated ? coverThumb(updated) : null) ?? covers,
          loading: false,
          durationMs: 4500,
          actions: updated ? this.viewActionIfClosed(updated, 'lyrics') : undefined,
        });
      } else {
        this.toast.notify({
          slotKey,
          kind: 'info',
          eyebrow: 'MIDI lyrics',
          message: title,
          detail: 'Already aligned (or no matching TTML/LRC reference found)',
          covers,
          loading: false,
          durationMs: 3800,
        });
      }
      return res;
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'Could not align MIDI lyrics.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'MIDI lyrics failed',
        message: title,
        detail: msg,
        covers,
        loading: false,
        durationMs: 5500,
      });
      throw err;
    } finally {
      this.markTask(key, 'lyrics-reflow', false);
    }
  }

  async applyLyricsCandidate(
    song: SongManifest,
    format: 'ttml' | 'lrc',
    content: string,
    providerLabel: string,
  ): Promise<SongManifest | null> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const covers = coverThumb(song);

    this.markTask(key, 'lyrics-write', true);
    try {
      const res = await firstValueFrom(
        this.songsService.applySongLyrics(song, { format, content }),
      );
      const updated = res.song ?? null;
      if (updated) this.commitSongUpdate(song, updated, [], false);
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Lyrics applied',
        message: updated ? songTitle(updated) : songTitle(song),
        detail: `${providerLabel} · ${format.toUpperCase()}`,
        covers: (updated ? coverThumb(updated) : null) ?? covers,
        durationMs: 3600,
      });
      return updated;
    } finally {
      this.markTask(key, 'lyrics-write', false);
    }
  }

  async uploadLyricsFile(song: SongManifest, file: File): Promise<SongManifest | null> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const covers = coverThumb(song);

    this.markTask(key, 'lyrics-write', true);
    try {
      const res = await firstValueFrom(this.songsService.uploadSongLyrics(song, file));
      const updated = res.song ?? null;
      if (updated) this.commitSongUpdate(song, updated, [], false);
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Lyrics uploaded',
        message: updated ? songTitle(updated) : songTitle(song),
        detail: file.name,
        covers: (updated ? coverThumb(updated) : null) ?? covers,
        durationMs: 3600,
      });
      return updated;
    } finally {
      this.markTask(key, 'lyrics-write', false);
    }
  }

  async deleteLyrics(song: SongManifest): Promise<SongManifest | null> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const covers = coverThumb(song);

    this.markTask(key, 'lyrics-write', true);
    try {
      const res = await firstValueFrom(this.songsService.deleteSongLyrics(song));
      const updated = res.song ?? null;
      if (updated) this.commitSongUpdate(song, updated, [], false);
      this.toast.notify({
        slotKey,
        kind: 'info',
        compact: true,
        message: `Removed lyrics for ${songTitle(song)}`,
        covers,
        durationMs: 3000,
      });
      return updated;
    } finally {
      this.markTask(key, 'lyrics-write', false);
    }
  }

  // ---------------------------------------------------------------------------
  // Album Cover & Artist Photo
  // ---------------------------------------------------------------------------

  async applyCoverUrl(
    song: SongManifest,
    url: string,
    sourceLabel?: string,
  ): Promise<SongManifest | null> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);

    this.markTask(key, 'cover', true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'Album artwork',
      message: title,
      detail: 'Downloading & embedding cover into stems…',
      covers: coverThumb(song),
    });

    try {
      const res = await firstValueFrom(this.songsService.applySongCover(song, url));
      clearTimeout(loadTimer);
      const updated = res.song ?? null;
      if (updated) {
        this.commitSongUpdate(song, updated, [], false, true);
      }
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Cover updated',
        message: updated ? songTitle(updated) : title,
        detail: sourceLabel ? `Applied from ${sourceLabel}` : 'Embedded into audio stems',
        covers: (updated ? coverThumb(updated) : null) ?? [url],
        loading: false,
        durationMs: 3800,
      });
      return updated;
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'Could not apply selected cover.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Cover update failed',
        message: title,
        detail: msg,
        loading: false,
        durationMs: 5200,
      });
      throw err;
    } finally {
      this.markTask(key, 'cover', false);
    }
  }

  async uploadCoverFile(song: SongManifest, file: File): Promise<SongManifest | null> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    const title = songTitle(song);

    this.markTask(key, 'cover', true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'Album artwork',
      message: title,
      detail: 'Embedding uploaded cover into stems…',
      covers: coverThumb(song),
    });

    try {
      const res = await firstValueFrom(this.songsService.uploadSongCover(song, file));
      clearTimeout(loadTimer);
      const updated = res.song ?? null;
      if (updated) {
        this.commitSongUpdate(song, updated, [], false, true);
      }
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Cover updated',
        message: updated ? songTitle(updated) : title,
        detail: file.name,
        covers: updated ? coverThumb(updated) : undefined,
        loading: false,
        durationMs: 3800,
      });
      return updated;
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'Could not upload cover.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Cover upload failed',
        message: title,
        detail: msg,
        loading: false,
        durationMs: 5200,
      });
      throw err;
    } finally {
      this.markTask(key, 'cover', false);
    }
  }

  async deleteCover(song: SongManifest): Promise<SongManifest | null> {
    const key = songKey(song);
    const slotKey = this.slotFor(key);
    this.markTask(key, 'cover', true);
    try {
      const res = await firstValueFrom(this.songsService.deleteSongCover(song));
      const updated = res.song ?? null;
      if (updated) this.commitSongUpdate(song, updated, [], false, true);
      this.toast.notify({
        slotKey,
        kind: 'info',
        compact: true,
        message: `Removed cover for ${songTitle(song)}`,
        durationMs: 3000,
      });
      return updated;
    } finally {
      this.markTask(key, 'cover', false);
    }
  }

  async applyArtistPhotoUrl(artist: string, url: string, sourceLabel: string): Promise<void> {
    const norm = artist.trim().toLowerCase();
    const slotKey = `artist-photo:${norm}`;
    this.markArtistTask(norm, true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'Artist photo',
      message: artist,
      detail: `Saving portrait from ${sourceLabel}…`,
    });

    try {
      await firstValueFrom(this.artistInfo.applyPhotoUrl(artist, url));
      clearTimeout(loadTimer);
      const fresh = this.artistInfo.info(artist)?.photo_url ?? url;
      const thumb = sizedImageUrl(fresh, 128) ?? fresh;
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Artist photo updated',
        message: artist,
        detail: `Applied from ${sourceLabel}`,
        covers: thumb ? [thumb] : undefined,
        loading: false,
        durationMs: 3800,
      });
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'Could not apply selected artist photo.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Artist photo failed',
        message: artist,
        detail: msg,
        loading: false,
        durationMs: 5000,
      });
      throw err;
    } finally {
      this.markArtistTask(norm, false);
    }
  }

  async uploadArtistPhotoFile(artist: string, file: File): Promise<void> {
    const norm = artist.trim().toLowerCase();
    const slotKey = `artist-photo:${norm}`;
    this.markArtistTask(norm, true);
    const loadTimer = this.scheduleLoadingToast(slotKey, {
      eyebrow: 'Artist photo',
      message: artist,
      detail: 'Uploading portrait…',
    });

    try {
      await firstValueFrom(this.artistInfo.uploadPhoto(artist, file));
      clearTimeout(loadTimer);
      const fresh = this.artistInfo.info(artist)?.photo_url;
      const thumb = fresh ? sizedImageUrl(fresh, 128) : null;
      this.toast.notify({
        slotKey,
        kind: 'success',
        eyebrow: 'Artist photo updated',
        message: artist,
        detail: file.name,
        covers: thumb ? [thumb] : undefined,
        loading: false,
        durationMs: 3800,
      });
    } catch (err) {
      clearTimeout(loadTimer);
      const msg = extractError(err, 'Could not upload artist photo.');
      this.toast.notify({
        slotKey,
        kind: 'error',
        eyebrow: 'Artist photo failed',
        message: artist,
        detail: msg,
        loading: false,
        durationMs: 5000,
      });
      throw err;
    } finally {
      this.markArtistTask(norm, false);
    }
  }

  async deleteArtistPhoto(artist: string): Promise<void> {
    const norm = artist.trim().toLowerCase();
    const slotKey = `artist-photo:${norm}`;
    this.markArtistTask(norm, true);
    try {
      await firstValueFrom(this.artistInfo.deletePhoto(artist));
      this.toast.notify({
        slotKey,
        kind: 'info',
        compact: true,
        message: `Removed photo for ${artist}`,
        durationMs: 3000,
      });
    } finally {
      this.markArtistTask(norm, false);
    }
  }

  // ---------------------------------------------------------------------------
  // Background-Safe Batch Metadata Save
  // ---------------------------------------------------------------------------

  async runBatchMetadataSave(
    targets: readonly SongManifest[],
    changes: SongMetadataUpdate,
  ): Promise<{
    res: BatchSongMetadataEditResult;
    pairs: { previous: SongRef; updated: SongManifest }[];
  }> {
    const refs: SongRef[] = targets.map(({ artist, album, title }) => ({ artist, album, title }));
    const slotKey = 'editor-batch-save';
    this.batchToastDetached = false;

    const initialProgress: BatchEditProgressEvent = {
      type: 'progress',
      processed: 0,
      total: targets.length,
      updated: 0,
      failed: 0,
      progress: 0,
      current_title: 'Preparing batch update…',
    };
    this.batchEditState.set({ running: true, progress: initialProgress });

    try {
      const CHUNK_SIZE = 500;
      const allSongs: SongManifest[] = [];
      const allErrors: { title: string; error: string }[] = [];
      let totalUpdated = 0;
      let totalFailed = 0;

      for (let offset = 0; offset < refs.length; offset += CHUNK_SIZE) {
        const chunk = refs.slice(offset, offset + CHUNK_SIZE);
        const chunkRes = await this.songsService.streamBatchUpdateSongMetadata(chunk, changes, (evt) => {
          const processed = offset + evt.processed;
          const total = refs.length;
          const progress = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 100;
          const mergedEvt: BatchEditProgressEvent = {
            ...evt,
            processed,
            total,
            updated: totalUpdated + evt.updated,
            failed: totalFailed + evt.failed,
            progress,
          };
          this.batchEditState.set({ running: true, progress: mergedEvt });
          if (this.batchToastDetached || this.entryActions.editingSongs().length <= 1) {
            this.batchToastDetached = true;
            this.toast.notify({
              slotKey,
              kind: 'info',
              eyebrow: 'Batch metadata',
              message: `Updating ${mergedEvt.processed}/${mergedEvt.total} songs (${mergedEvt.progress}%)`,
              detail: mergedEvt.current_title,
              icon: 'sliders',
              loading: true,
              durationMs: null,
            });
          }
        });
        totalUpdated += chunkRes.updated;
        totalFailed += chunkRes.failed;
        allErrors.push(...(chunkRes.errors ?? []));
        allSongs.push(...(chunkRes.songs ?? []));
      }

      const res: BatchSongMetadataEditResult = {
        updated: totalUpdated,
        failed: totalFailed,
        errors: allErrors,
        songs: allSongs,
      };

      const pairs: { previous: SongRef; updated: SongManifest }[] = [];
      const updatedByIndex = res.songs ?? [];
      if (updatedByIndex.length === targets.length) {
        for (let i = 0; i < targets.length; i++) {
          pairs.push({ previous: refs[i], updated: updatedByIndex[i] });
        }
      } else {
        const remaining = [...updatedByIndex];
        for (const prev of refs) {
          const idx = remaining.findIndex(
            (u) => u.title.toLowerCase() === prev.title.toLowerCase(),
          );
          if (idx >= 0) {
            pairs.push({ previous: prev, updated: remaining.splice(idx, 1)[0] });
          }
        }
      }

      if (pairs.length) {
        this.library.replaceSongsBatch(pairs);
        const byOld = new Map(pairs.map((p) => [songKey(p.previous), p.updated]));
        const active = this.songsService.currentSong();
        if (active) {
          const hit = byOld.get(songKey(active));
          if (hit) {
            this.songsService.setNowPlaying(hit, this.songsService.currentQueueTaskId());
          }
        }
        if (this.entryActions.editingSongs().length > 1) {
          this.entryActions.editingSongs.update((list) =>
            list.map((s) => byOld.get(songKey(s)) ?? s),
          );
        }
        const anyPlaylistImpact = pairs.some(
          ({ previous, updated }) =>
            previous.artist !== updated.artist ||
            previous.album !== updated.album ||
            previous.title !== updated.title,
        );
        if (anyPlaylistImpact) {
          this.playlists.refresh();
        }
        this.catalogTools.refreshStats();
      }

      this.batchEditState.set({
        running: false,
        progress: {
          type: 'progress',
          processed: targets.length,
          total: targets.length,
          updated: res.updated,
          failed: res.failed,
          progress: 100,
          current_title:
            res.failed > 0
              ? `Completed: ${res.updated} updated, ${res.failed} failed`
              : `Completed: ${res.updated} songs updated`,
        },
      });

      const sampleCovers: string[] = [];
      for (const pair of pairs) {
        const raw = songCover(pair.updated);
        const url = raw ? sizedImageUrl(raw, 128) : null;
        if (url && !sampleCovers.includes(url)) {
          sampleCovers.push(url);
          if (sampleCovers.length >= 3) break;
        }
      }

      this.toast.notify({
        slotKey,
        kind: res.failed > 0 && res.updated === 0 ? 'error' : 'success',
        eyebrow: 'Batch edit complete',
        message:
          res.failed > 0
            ? `Updated ${res.updated} songs (${res.failed} failed)`
            : `Updated ${res.updated} ${res.updated === 1 ? 'song' : 'songs'}`,
        detail: res.failed > 0 ? res.errors[0]?.error : undefined,
        covers: sampleCovers.length ? sampleCovers : undefined,
        coverCount: sampleCovers.length > 1 ? res.updated : undefined,
        loading: false,
        durationMs: 4800,
      });

      return { res, pairs };
    } catch (err) {
      this.batchEditState.set({ running: false, progress: null });
      const msg = extractError(err, 'Could not save batch metadata.');
      if (this.batchToastDetached) {
        this.toast.notify({
          slotKey,
          kind: 'error',
          eyebrow: 'Batch edit failed',
          message: `Failed updating ${targets.length} songs`,
          detail: msg,
          loading: false,
          durationMs: 6500,
        });
      }
      throw err;
    } finally {
      this.batchToastDetached = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Internal State Sync & Helpers
  // ---------------------------------------------------------------------------

  private commitSongUpdate(
    previous: SongManifest,
    updated: SongManifest,
    syncFields: string[],
    reloadMelody: boolean,
    refreshPlaylists = false,
  ): void {
    const prevKey = songKey(previous);
    this.library.replaceSong(previous, updated);

    const active = this.songsService.currentSong();
    if (active && songKey(active) === prevKey) {
      this.songsService.setNowPlaying(updated, this.songsService.currentQueueTaskId());
      if (reloadMelody) {
        this.melodySynth.clear();
        void this.melodySynth.loadForSong(updated, this.audioPlayer.playbackMode());
      }
    }

    const renamed =
      previous.artist !== updated.artist ||
      previous.album !== updated.album ||
      previous.title !== updated.title;
    if (renamed || refreshPlaylists) {
      this.playlists.refresh();
    }
    this.catalogTools.refreshStats();

    if (this.entryActions.editingSongs().some((s) => songKey(s) === prevKey)) {
      this.entryActions.editingSongs.update((list) =>
        list.map((s) => (songKey(s) === prevKey ? updated : s)),
      );
    }

    this.lastSongUpdate.set({
      seq: ++this.updateSeq,
      previousKey: prevKey,
      updated,
      syncFields,
      reloadMelody,
    });
  }

  private isSongOpenInEditor(song: SongRef): boolean {
    const targetKey = songKey(song);
    return this.entryActions.editingSongs().some((s) => songKey(s) === targetKey);
  }

  private openSongInEditor(song: SongManifest, tab: SongEditorTabId): void {
    this.requestInitialTab(tab);
    this.entryActions.openEditor([song]);
  }

  private viewActionIfClosed(song: SongManifest, tab: SongEditorTabId) {
    if (this.isSongOpenInEditor(song)) return undefined;
    return [
      {
        label: 'View',
        variant: 'primary' as const,
        dismissOnClick: true,
        onClick: () => this.openSongInEditor(song, tab),
      },
    ];
  }

  private slotFor(key: string): string {
    return `song-edit:${key}`;
  }

  private scheduleLoadingToast(
    slotKey: string,
    payload: {
      eyebrow: string;
      message: string;
      detail: string;
      covers?: string[];
      icon?: 'sparkles' | 'mic' | 'sliders';
    },
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.toast.notify({
        slotKey,
        kind: 'info',
        eyebrow: payload.eyebrow,
        message: payload.message,
        detail: payload.detail,
        covers: payload.covers,
        icon: payload.icon,
        loading: true,
        durationMs: null,
      });
    }, DELAYED_LOADING_TOAST_MS);
  }

  private markTask(key: string, kind: SongTaskKind, running: boolean): void {
    this.activeSongTasks.update((cur) => {
      const next = new Map(cur);
      const set = new Set(next.get(key) ?? []);
      if (running) {
        set.add(kind);
        next.set(key, set);
      } else {
        set.delete(kind);
        if (set.size === 0) next.delete(key);
        else next.set(key, set);
      }
      return next;
    });
  }

  private markArtistTask(normArtist: string, running: boolean): void {
    this.activeArtistPhotoTasks.update((cur) => {
      const next = new Set(cur);
      if (running) next.add(normArtist);
      else next.delete(normArtist);
      return next;
    });
  }
}