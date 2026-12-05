import type { QueueItem } from '../../features/queue/interfaces/queue.models';
import type { DuetVocalRanges } from './vocal-fit';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, firstValueFrom, map } from 'rxjs';

import { API_URL } from '../../app.config';

export type LyricsLevel = 'word' | 'line' | 'none';
export type LyricsFetchMode = 'auto' | 'ttml' | 'lrc';
export type BatchLyricsScope = 'missing' | 'upgrade' | 'all';
export type BatchMetadataConflictPolicy = 'missing_only' | 'overwrite';
export type BatchMidiArchiveMode = 'attach_only' | 'attach_and_import';

export interface SongTarget {
  artist: string;
  album: string;
  title: string;
}

export interface SongsPageParams {
  offset?: number;
  limit?: number;
  sort?: string;
  lyrics_filter?: string;
  source_filter?: string;
  q?: string;
  singer_min_hz?: number | null;
  singer_max_hz?: number | null;
}

export interface SongsPageResponse {
  items: SongManifest[];
  total: number;
  offset: number;
  limit: number;
  etag: string;
}

export interface AlbumSummary {
  key: string;
  artist: string;
  album: string;
  display_artist: string;
  display_album: string;
  cover_url: string | null;
  song_count: number;
  year: number;
  duration: number;
  added: number;
}

export interface ArtistSummary {
  key: string;
  artist: string;
  display_artist: string;
  cover_url: string | null;
  song_count: number;
  album_count: number;
  year: number;
  duration: number;
  added: number;
}

export interface GenreSummary {
  key: string;
  display_genre: string;
  cover_urls: string[];
  song_count: number;
  year: number;
  duration: number;
  added: number;
}

export interface CatalogPageResponse<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
}

export interface ServerSearchAlbumHit {
  artist: string;
  album: string;
  display_artist: string;
  display_album: string;
  cover_url: string | null;
  song_count: number;
}

export interface ServerSearchArtistHit {
  key: string;
  artist: string;
  display_artist: string;
  cover_url: string | null;
  song_count: number;
  album_count: number;
}

export interface ServerSearchPlaylistHit {
  id: string;
  name: string;
  cover_urls: string[];
  song_count: number;
}

export interface ServerSearchResponse {
  songs: SongManifest[];
  albums: ServerSearchAlbumHit[];
  artists: ServerSearchArtistHit[];
  playlists: ServerSearchPlaylistHit[];
}

export interface LyricsCandidate {
  found: boolean;
  provider?: string;
  level?: LyricsLevel;
  format?: 'ttml' | 'lrc';
  content?: string;
}

export interface LyricsAutoSyncResult {
  lyrics_file: string;
  lyrics_format: 'ttml' | 'lrc';
  vocal_source?: string;
  current_offset_ms: number;
  recommended_offset_ms: number;
  delta_ms: number;
  offset_ms: number;
  confidence: number;
  peak_score?: number;
  current_score?: number;
  improvement?: number;
  prominence?: number;
  overlap_ratio_before?: number;
  overlap_ratio_after?: number;
  should_apply: boolean;
  applied: boolean;
  locked?: boolean;
  reason: string;
}

export interface SongLyricsSyncInfo {
  offset_ms: number;
  recommended_offset_ms: number;
  confidence: number;
  overlap_ratio?: number | null;
  auto_synced: boolean;
}

export interface MelodyGuideNote {
  start_ms: number;
  end_ms: number;
  midi: number;
  midi_exact?: number;
  velocity?: number;
  stability?: number;
  part?: number;
  role?: number;
  legato?: boolean;
  pitch_cents?: number[];
  expr?: number[];
}

export interface MidiAlignmentInfo {
  method: 'lyric_anchors' | 'vocal_envelope' | 'vocal_pitch_chroma' | 'unaligned' | 'none' | string;
  confidence: number;
  reliable?: boolean;
  anchors: number;
  tempo_ratio?: number;
  offset_ms?: number;
  fine_offset_ms?: number;
  semitone_shift?: number;
  /** Key difference folded mod 12 into [-6, +5] so octave offsets (-12/+12) never transpose the MIDI band. */
  key_shift_mod12?: number;
  pitch_agreement?: number;
  /** Piecewise [midi_ms, audio_ms] anchor pairs for exact Studio <-> MIDI timeline switching. */
  time_map?: [number, number][];
}

export interface MidiTrackCandidate {
  score: number;
  track: number;
  channel: number;
  channel_display: number;
  track_name: string;
  program: number;
  note_count: number;
  mono: number;
  lyric_sync: number;
  lyric_recall: number;
  name_pos: boolean;
}

export interface MidiMelodyLayer {
  track: number;
  channel: number;
  channel_display: number;
  track_name: string;
  role:
    | 'primary'
    | 'unison_double'
    | 'complementary'
    | 'harmony_double'
    | 'named_layer'
    | 'manual_layer'
    | string;
  score: number;
}

export interface MelodyGuide {
  schema_version: number;
  source: 'midi_upload' | 'midi_karaoke' | 'midi_karaoke_aligned' | string;
  engine?: string;
  source_stem?: string;
  analysis_source?: string;
  hop_ms: number;
  pitch_bend_range: number;
  tuning_cents_offset: number;
  bpm?: number | null;
  musical_key?: string | null;
  duration_ms: number;
  midi_channel?: number | null;
  midi_track?: number | null;
  midi_channels?: number[] | null;
  alignment?: MidiAlignmentInfo | null;
  phrases?: [number, number, number][];
  notes: MelodyGuideNote[];
}

export interface MelodyUploadResult {
  has_melody_guide: boolean;
  has_midi_karaoke?: boolean;
  note_count: number;
  verdict?: string;
  melody_channel?: number | null;
  melody_track?: number | null;
  melody_channels?: number[];
  melody_tracks?: number[];
  melody_layers?: MidiMelodyLayer[];
  alignment?: MidiAlignmentInfo | null;
  applied_to_original?: boolean;
  filled_lyrics?: boolean;
  melody_disabled?: boolean;
}

export interface MidiPromoteResult {
  promoted: number;
  skipped: number;
  failed: number;
}

export interface CoverCandidate {
  url: string;
  preview_url: string;
  source: string;
  artist: string;
  album: string;
  title: string;
  confidence: number;
}

export interface SongFile {
  name: string;
  url: string;
  level?: LyricsLevel;
}

export interface SongProcessingProvenance {
  mode?: 'basic' | 'karaoke' | 'full' | 'midi_only';
  separation_quality?: 'fast' | 'balanced' | 'studio';
  output_quality?: string;
  format?: string;
  models_used?: string[];
  inference_device?: string;
  source_sample_rate?: number | null;
  source_bitrate?: number | null;
  stem_sizes_bytes?: Record<string, number>;
  processed_at?: string;
}

export interface VocalFxSummary {
  reverb_size: 'small' | 'medium' | 'large';
  reverb_tone: 'dark' | 'neutral' | 'bright';
  delay_subdivision: string | null;
  delay_ms: number | null;
  has_telephone_sections: boolean;
  has_hard_autotune: boolean;
  baseline_brightness: number;
  has_pan_automation: boolean;
  analysis_source?: string;
}

export interface VocalProfile {
  schema_version: number;
  source_stem: string;
  analysis_source?: string;
  fused_with_full_vocals?: boolean;
  has_backing_stem?: boolean;
  note_fields: string[];
  /** [start_ms, end_ms, midi_exact, energy_0_1, part(0=v1,1=v2,2=both), role(0=lead,1=bg)] */
  notes: [number, number, number, number, number, number][];
  fx_summary?: VocalFxSummary;
  fx_segments: {
    hop_ms: number;
    loudness: number[];
    reverb: number[];
    delay?: number[];
    harmony: number[];
    width?: number[];
    grit: number[];
    filter?: number[];
    brightness?: number[];
    autotune?: number[];
    compression?: number[];
    pan?: number[];
  };
}

export interface SongAnalysisOptions {
  vocal_range: boolean;
  musical_key: boolean;
  bpm: boolean;
  replaygain: boolean;
  save_karaoke_stems?: boolean;
}

export interface BatchSongAnalysisOptions extends SongAnalysisOptions {
  missing_only: boolean;
  songs?: SongTarget[];
}

export interface BatchMidiArchiveOptions {
  archive_path: string;
  mode: BatchMidiArchiveMode;
  overwrite_existing_midi: boolean;
  include_possible: boolean;
  verify_title_only_with_lyrics: boolean;
  max_standalone: number;
  dry_run: boolean;
}

export interface MidiArchiveProposal {
  artist: string;
  album: string;
  title: string;
  display_title: string;
  display_artist: string;
  display_album: string;
  match_type: 'exact' | 'primary_artist' | 'title_verified' | 'lyric_shingle' | string;
  confidence: number;
  midi_file: string;
  verdict: string;
  has_lyrics: boolean;
  score: number;
}

export interface MetadataProposal {
  artist: string;
  album: string;
  title: string;
  display_title: string;
  display_artist: string;
  display_album: string;
  current: Record<string, unknown>;
  proposed: Record<string, unknown>;
  confidence: number;
  source: string;
}

export interface BatchMetadataSelection {
  artist: string;
  album: string;
  title: string;
  changes: Record<string, unknown>;
}

export interface AnalysisTaskStatus {
  task_id: string;
  kind?: 'analysis' | 'lyrics' | 'metadata' | 'midi_archive';
  mode?: BatchMidiArchiveMode | string;
  status: string;
  progress: number;
  step: string;
  total?: number;
  processed?: number;
  analyzed?: number;
  updated?: number;
  upgraded?: number;
  matched?: number;
  applied?: number;
  skipped?: number;
  failed?: number;
  unique_parsed?: number;
  duplicates_skipped?: number;
  standalone_imported?: number;
  dry_run?: boolean;
  cover_only?: boolean;
  proposals?: MetadataProposal[];
  error?: string;
}

export interface LibraryStats {
  total_songs: number;
  total_artists: number;
  total_albums: number;
  duet_songs: number;
  total_duration_seconds: number;
  total_bytes: number;
  lyrics: { word: number; line: number; none: number };
  analysis: {
    vocal_range: number;
    vocal_profile?: number;
    melody_guide?: number;
    midi_karaoke?: number;
    standalone_midi?: number;
    musical_key: number;
    bpm: number;
    replaygain: number;
  };
  formats: Record<string, number>;
  health: { missing_stems: number; missing_covers: number };
  roots: { path: string; available: boolean; song_count: number; used_bytes: number }[];
  midi_root?: { path: string; available: boolean; song_count: number; used_bytes: number };
}

export interface LibraryCleanupResult {
  freed_bytes: number;
  removed_files: number;
  skipped_locked?: number;
  skipped_active_temp?: boolean;
}

export type SongMetadataUpdate = Partial<
  Omit<
    SongManifest,
    | 'stems'
    | 'lyrics'
    | 'covers'
    | 'cover_url'
    | 'master'
    | 'path'
    | 'root_index'
    | 'duration_seconds'
    | 'date_added'
    | 'max_offset_ms'
    | 'vocal_min_hz'
    | 'vocal_max_hz'
    | 'vocal_median_hz'
    | 'formant_base_hz'
    | 'vocal_gender'
    | 'has_vocal_profile'
    | 'has_melody_guide'
    | 'melody_url'
    | 'melody_source'
    | 'has_midi_karaoke'
    | 'is_midi_only'
    | 'midi_url'
    | 'midi_lyrics_url'
    | 'melody_midi_url'
    | 'midi_melody_channel'
    | 'midi_melody_track'
    | 'midi_melody_channels'
    | 'midi_melody_tracks'
    | 'midi_melody_layers'
    | 'midi_duration_seconds'
    | 'midi_alignment'
    | 'processing'
    | 'lyrics_sync'
    | 'vocal_min_note'
    | 'vocal_max_note'
    | 'vocal_tessitura_min_hz'
    | 'vocal_tessitura_max_hz'
    | 'vocal_tessitura_min_note'
    | 'vocal_tessitura_max_note'
    | 'vocal_voice_type'
    | 'duet_vocal_ranges'
    | 'replaygain_track_gain'
    | 'replaygain_track_peak'
    | 'replaygain_album_gain'
    | 'replaygain_album_peak'
  >
> & {
  replaygain_track_gain?: string | number | null;
  replaygain_track_peak?: string | number | null;
  replaygain_album_gain?: string | number | null;
  replaygain_album_peak?: string | number | null;
};

export interface SongManifest {
  artist: string;
  album: string;
  title: string;
  display_title?: string;
  display_artist?: string;
  display_album?: string;
  stems: SongFile[];
  lyrics: SongFile[];
  lyrics_level?: LyricsLevel;
  is_duet?: boolean;
  lyrics_offset_ms?: number;
  lyrics_sync?: SongLyricsSyncInfo | null;
  has_melody_guide?: boolean;
  melody_url?: string | null;
  melody_source?: string | null;
  has_midi_karaoke?: boolean;
  is_midi_only?: boolean;
  midi_url?: string | null;
  midi_lyrics_url?: string | null;
  melody_midi_url?: string | null;
  midi_melody_channel?: number | null;
  midi_melody_track?: number | null;
  midi_melody_channels?: number[] | null;
  midi_melody_tracks?: number[] | null;
  midi_melody_layers?: MidiMelodyLayer[] | null;
  midi_melody_disabled?: boolean;
  midi_duration_seconds?: number | null;
  midi_alignment?: MidiAlignmentInfo | null;
  covers: SongFile[];
  cover_url?: string | null;
  master: string | null;
  path?: string;
  root_index?: number;
  album_artist?: string | null;
  year?: string | number | null;
  genre?: string | null;
  track_number?: number | null;
  disc_number?: number | null;
  comment?: string | null;
  composer?: string | null;
  bpm?: number | null;
  musical_key?: string | null;
  replaygain_track_gain?: string | number | null;
  replaygain_track_peak?: string | number | null;
  replaygain_album_gain?: string | number | null;
  replaygain_album_peak?: string | number | null;
  duration_seconds?: number | null;
  date_added?: string | number | null;
  max_offset_ms?: number | null;
  vocal_min_hz?: number | null;
  vocal_max_hz?: number | null;
  vocal_median_hz?: number | null;
  formant_base_hz?: number | null;
  vocal_gender?: 'male' | 'female' | 'neutral' | null;
  has_vocal_profile?: boolean;
  processing?: SongProcessingProvenance | null;
  vocal_min_note?: string | null;
  vocal_max_note?: string | null;
  vocal_tessitura_min_hz?: number | null;
  vocal_tessitura_max_hz?: number | null;
  vocal_tessitura_min_note?: string | null;
  vocal_tessitura_max_note?: string | null;
  vocal_voice_type?: 'Bass' | 'Baritone' | 'Tenor' | 'Alto' | 'Mezzo-Soprano' | 'Soprano' | null;
  duet_vocal_ranges?: DuetVocalRanges | null;
}

const STEM_SUFFIX_RE =
  /\s*[\(\[]\s*(?:lead\s+vocals?|backing\s+vocals?|background\s+vocals?|no\s+vocals?|guide\s+melody|melody|vocals?|instrumental|drums|bass|guitar|piano|other)\s*[\)\]]\s*$/i;

export function cleanStemTitle(title: string | null | undefined): string {
  if (!title) return '';
  const cleaned = title.replace(STEM_SUFFIX_RE, '').trim();
  return cleaned || title;
}

export function sanitizeManifest(song: SongManifest): SongManifest {
  return {
    ...song,
    display_title: cleanStemTitle(song.display_title || song.title),
  };
}

/** Resolves all valid 0-indexed melody channels (excluding drum ch 9) for a MIDI/hybrid song. */
export function resolveSongMidiMelodyChannels(
  song: Pick<SongManifest, 'midi_melody_channel' | 'midi_melody_channels'> | null | undefined,
): number[] {
  if (!song) return [];
  const valid = new Set<number>();
  if (Array.isArray(song.midi_melody_channels)) {
    for (const ch of song.midi_melody_channels) {
      if (typeof ch === 'number' && Number.isInteger(ch) && ch >= 0 && ch <= 15 && ch !== 9) {
        valid.add(ch);
      }
    }
  }
  if (
    valid.size === 0 &&
    typeof song.midi_melody_channel === 'number' &&
    Number.isInteger(song.midi_melody_channel) &&
    song.midi_melody_channel >= 0 &&
    song.midi_melody_channel <= 15 &&
    song.midi_melody_channel !== 9
  ) {
    valid.add(song.midi_melody_channel);
  }
  return Array.from(valid);
}

/** Folds a semitone shift into [-6, +5] so octave offsets (-12, +12) yield 0 key difference. */
export function resolveMidiBandKeyCompensation(align: MidiAlignmentInfo | null | undefined): number {
  if (!align || !(align.reliable || (align.confidence ?? 0) >= 0.45)) return 0;
  if (typeof align.key_shift_mod12 === 'number' && Number.isFinite(align.key_shift_mod12)) {
    return Math.max(-6, Math.min(5, Math.trunc(align.key_shift_mod12)));
  }
  if (typeof align.semitone_shift === 'number' && Number.isFinite(align.semitone_shift)) {
    const st = Math.trunc(align.semitone_shift);
    return ((((st + 6) % 12) + 12) % 12) - 6;
  }
  return 0;
}

export const songTitle = (song: SongManifest): string =>
  cleanStemTitle(song.display_title || song.title);
export const songArtist = (song: SongManifest): string => song.display_artist || song.artist;
export const songAlbum = (song: SongManifest): string => song.display_album || song.album;
export const hasVocalRange = (
  song: Pick<SongManifest, 'vocal_min_hz' | 'vocal_max_hz'>,
): boolean => Number.isFinite(song.vocal_min_hz) && Number.isFinite(song.vocal_max_hz);
export const hasVocalStem = (song: Pick<SongManifest, 'stems'>): boolean =>
  song.stems.some((stem) => /\((?:lead\s+)?vocals\)\.[a-z0-9]+$/i.test(stem.name));
export const hasKaraokeStems = (song: Pick<SongManifest, 'stems'>): boolean =>
  song.stems.some((stem) => /\(lead\s+vocals\)\.[a-z0-9]+$/i.test(stem.name)) &&
  song.stems.some((stem) => /\(backing\s+vocals\)\.[a-z0-9]+$/i.test(stem.name));

@Injectable({ providedIn: 'root' })
export class SongsService {
  private readonly http = inject(HttpClient);
  private readonly vocalRangeRequests = new Map<string, Promise<SongManifest | null>>();
  private readonly vocalRangeAttempts = new Set<string>();
  readonly selectedSong = signal<SongManifest | null>(null);
  readonly selectedSongQueueTaskId = signal<string | null>(null);
  readonly playRequested = signal(false);
  readonly currentSong = signal<SongManifest | null>(null);
  readonly currentQueueTaskId = signal<string | null>(null);
  readonly queueTrackRequest = signal<QueueItem | null>(null);

  requestQueueTrack(item: QueueItem): void {
    this.queueTrackRequest.set(item);
  }

  consumeQueueTrackRequest(): void {
    this.queueTrackRequest.set(null);
  }

  setNowPlaying(song: SongManifest | null, queueTaskId: string | null = null): void {
    this.currentSong.set(song ? sanitizeManifest(song) : null);
    this.currentQueueTaskId.set(queueTaskId);
  }

  selectSong(
    song: SongManifest,
    playImmediately = false,
    queueTaskId: string | null = null,
  ): void {
    const clean = sanitizeManifest(song);
    this.selectedSong.set(clean);
    this.selectedSongQueueTaskId.set(queueTaskId);
    this.playRequested.set(playImmediately);
  }

  consumePlayRequest(): void {
    this.playRequested.set(false);
  }

  getSongsPage(options: SongsPageParams = {}): Observable<SongsPageResponse> {
    let params = new HttpParams()
      .set('offset', String(Math.max(0, options.offset ?? 0)))
      .set('limit', String(Math.max(1, Math.min(500, options.limit ?? 150))))
      .set('sort', options.sort ?? 'az')
      .set('lyrics_filter', options.lyrics_filter ?? 'all')
      .set('source_filter', options.source_filter ?? 'all');
    if (options.q?.trim()) {
      params = params.set('q', options.q.trim());
    }
    if (typeof options.singer_min_hz === 'number' && Number.isFinite(options.singer_min_hz) && options.singer_min_hz > 0) {
      params = params.set('singer_min_hz', String(options.singer_min_hz));
    }
    if (typeof options.singer_max_hz === 'number' && Number.isFinite(options.singer_max_hz) && options.singer_max_hz > 0) {
      params = params.set('singer_max_hz', String(options.singer_max_hz));
    }
    return this.http.get<SongsPageResponse>(`${API_URL}/api/songs/page`, { params }).pipe(
      map((res) => ({
        ...res,
        items: (res.items ?? []).map(sanitizeManifest),
      })),
    );
  }

  getAlbumsPage(offset = 0, limit = 150, sort = 'az'): Observable<CatalogPageResponse<AlbumSummary>> {
    const params = new HttpParams()
      .set('offset', String(Math.max(0, offset)))
      .set('limit', String(Math.max(1, Math.min(500, limit))))
      .set('sort', sort);
    return this.http.get<CatalogPageResponse<AlbumSummary>>(`${API_URL}/api/catalog/albums`, { params });
  }

  getArtistsPage(offset = 0, limit = 150, sort = 'az'): Observable<CatalogPageResponse<ArtistSummary>> {
    const params = new HttpParams()
      .set('offset', String(Math.max(0, offset)))
      .set('limit', String(Math.max(1, Math.min(500, limit))))
      .set('sort', sort);
    return this.http.get<CatalogPageResponse<ArtistSummary>>(`${API_URL}/api/catalog/artists`, { params });
  }

  getGenresPage(offset = 0, limit = 150, sort = 'az'): Observable<CatalogPageResponse<GenreSummary>> {
    const params = new HttpParams()
      .set('offset', String(Math.max(0, offset)))
      .set('limit', String(Math.max(1, Math.min(500, limit))))
      .set('sort', sort);
    return this.http.get<CatalogPageResponse<GenreSummary>>(`${API_URL}/api/catalog/genres`, { params });
  }

  getGroupSongs(kind: 'album' | 'artist' | 'genre', key: string): Observable<SongManifest[]> {
    const params = new HttpParams().set('kind', kind).set('key', key);
    return this.http
      .get<SongManifest[]>(`${API_URL}/api/catalog/group-songs`, { params })
      .pipe(map((songs) => (songs ?? []).map(sanitizeManifest)));
  }

  searchCatalog(q: string, limit = 20): Observable<ServerSearchResponse> {
    const params = new HttpParams()
      .set('q', q)
      .set('limit', String(Math.max(1, Math.min(200, limit))));
    return this.http.get<ServerSearchResponse>(`${API_URL}/api/search`, { params }).pipe(
      map((res) => ({
        songs: (res.songs ?? []).map(sanitizeManifest),
        albums: res.albums ?? [],
        artists: res.artists ?? [],
        playlists: res.playlists ?? [],
      })),
    );
  }

  getManifest(artist: string, album: string, title: string): Observable<SongManifest> {
    return this.http
      .get<SongManifest>(
        `${API_URL}/api/songs/${encodeURIComponent(artist)}/${encodeURIComponent(album)}/${encodeURIComponent(title)}`,
      )
      .pipe(map(sanitizeManifest));
  }

  getSongVocalProfile(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<VocalProfile> {
    return this.http.get<VocalProfile>(`${this.songUrl(song)}/vocal-profile`);
  }

  getSongMelodyGuide(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<MelodyGuide> {
    return this.http.get<MelodyGuide>(`${this.songUrl(song)}/melody`);
  }

  getSongMidiMelodyGuide(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<MelodyGuide> {
    return this.http.get<MelodyGuide>(`${this.songUrl(song)}/melody/midi`);
  }

  getSongMelodyMidiUrl(song: Pick<SongManifest, 'artist' | 'album' | 'title'>): string {
    return `${this.songUrl(song)}/melody.mid`;
  }

  uploadSongMelodyGuide(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    file: File,
  ): Observable<MelodyUploadResult> {
    const body = new FormData();
    body.append('file', file);
    return this.http.post<MelodyUploadResult>(`${this.songUrl(song)}/melody`, body);
  }

  deleteSongMelodyGuide(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<{ has_melody_guide: boolean }> {
    return this.http.delete<{ has_melody_guide: boolean }>(`${this.songUrl(song)}/melody`);
  }

listSongMidiTracks(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<{
    file: string;
    verdict: string;
    melody_disabled?: boolean;
    selected_track: number | null;
    selected_channel: number | null;
    selected_tracks?: number[];
    selected_channels?: number[];
    selected_layers?: MidiMelodyLayer[];
    candidates: MidiTrackCandidate[];
  }> {
    return this.http.get<{
      file: string;
      verdict: string;
      melody_disabled?: boolean;
      selected_track: number | null;
      selected_channel: number | null;
      selected_tracks?: number[];
      selected_channels?: number[];
      selected_layers?: MidiMelodyLayer[];
      candidates: MidiTrackCandidate[];
    }>(`${this.songUrl(song)}/midi/tracks`);
  }

  selectSongMidiTrack(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    options: {
      track?: number | null;
      channel?: number | null;
      streams?: { track: number; channel: number }[] | null;
      channels?: number[] | null;
      disable_melody?: boolean;
      apply_aligned_melody?: boolean;
    },
  ): Observable<Record<string, unknown>> {
    return this.http.post<Record<string, unknown>>(
      `${this.songUrl(song)}/midi/select-track`,
      options,
    );
  }

  deleteSongMidiKaraoke(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<{ has_midi_karaoke: boolean }> {
    return this.http.delete<{ has_midi_karaoke: boolean }>(`${this.songUrl(song)}/midi`);
  }

  analyzeSongVocalRange(song: SongManifest, force = false): Promise<SongManifest | null> {
    const key = `${song.artist}\u0000${song.album}\u0000${song.title}`;
    if (hasVocalRange(song) && !force) return Promise.resolve(song);
    if (this.vocalRangeAttempts.has(key) && !force) return Promise.resolve(null);
    const pending = this.vocalRangeRequests.get(key);
    if (pending) return pending;

    const request = firstValueFrom(
      this.http.post<{ song: SongManifest }>(`${this.songUrl(song)}/vocal-range/analyze`, {
        vocal_range: true,
        replaygain: false,
      }),
    )
      .then(({ song: updated }) => {
        const clean = sanitizeManifest(updated);
        this.vocalRangeAttempts.add(key);
        this.currentSong.update((current) =>
          current && songIdentity(current) === key ? clean : current,
        );
        return clean;
      })
      .finally(() => {
        this.vocalRangeRequests.delete(key);
      });
    this.vocalRangeRequests.set(key, request);
    return request;
  }

  analyzeSongMusicalKey(song: SongManifest): Promise<SongManifest> {
    return this.analyzeSongAudio(song, {
      vocal_range: false,
      musical_key: true,
      bpm: false,
      replaygain: false,
    });
  }

  analyzeSongAudio(song: SongManifest, options: SongAnalysisOptions): Promise<SongManifest> {
    return firstValueFrom(
      this.http.post<{ song: SongManifest }>(`${this.songUrl(song)}/vocal-range/analyze`, options),
    ).then(({ song: updated }) => {
      const clean = sanitizeManifest(updated);
      this.currentSong.update((current) =>
        current && songIdentity(current) === songIdentity(song) ? clean : current,
      );
      return clean;
    });
  }

  getLibraryStats(): Observable<LibraryStats> {
    return this.http.get<LibraryStats>(`${API_URL}/api/library/stats`);
  }

  rescanLibrary(): Observable<{ total_songs: number }> {
    return this.http.post<{ total_songs: number }>(`${API_URL}/api/library/rescan`, {});
  }

  promoteStandaloneMidi(overwrite = false): Observable<MidiPromoteResult> {
    return this.http.post<MidiPromoteResult>(`${API_URL}/api/library/promote-midi`, { overwrite });
  }

  cleanupLibrary(options: {
    clear_work_dirs?: boolean;
    clear_image_cache?: boolean;
  }): Observable<LibraryCleanupResult> {
    return this.http.post<LibraryCleanupResult>(`${API_URL}/api/library/cleanup`, options);
  }

  getActiveBatchTasks(): Observable<Record<string, AnalysisTaskStatus>> {
    return this.http.get<Record<string, AnalysisTaskStatus>>(`${API_URL}/api/batch/active`);
  }

  startLibraryReanalysis(
    options: BatchSongAnalysisOptions,
  ): Observable<{ task_id: string; status: string }> {
    return this.http.post<{ task_id: string; status: string }>(
      `${API_URL}/api/songs/reanalyze`,
      options,
    );
  }

  startBatchLyrics(options: {
    scope: BatchLyricsScope;
    include_locked?: boolean;
  }): Observable<{ task_id: string; status: string }> {
    return this.http.post<{ task_id: string; status: string }>(
      `${API_URL}/api/batch/lyrics`,
      options,
    );
  }

  startBatchMetadata(options: {
    fields: string[];
    conflict_policy: BatchMetadataConflictPolicy;
    dry_run: boolean;
  }): Observable<{ task_id: string; status: string }> {
    return this.http.post<{ task_id: string; status: string }>(
      `${API_URL}/api/batch/metadata`,
      options,
    );
  }

  startBatchCovers(options: {
    overwrite: boolean;
    dry_run: boolean;
  }): Observable<{ task_id: string; status: string }> {
    return this.http.post<{ task_id: string; status: string }>(
      `${API_URL}/api/batch/covers`,
      options,
    );
  }

  applyBatchMetadata(
    selections: BatchMetadataSelection[],
  ): Observable<{ updated: number; failed: number }> {
    return this.http.post<{ updated: number; failed: number }>(
      `${API_URL}/api/batch/metadata/apply`,
      { selections },
    );
  }

  startBatchMidiArchive(
    options: BatchMidiArchiveOptions,
  ): Observable<{ task_id: string; status: string }> {
    return this.http.post<{ task_id: string; status: string }>(
      `${API_URL}/api/batch/midi-archive`,
      options,
    );
  }

  getAnalysisTaskStatus(taskId: string): Observable<AnalysisTaskStatus> {
    return this.http.get<AnalysisTaskStatus>(
      `${API_URL}/api/status/${encodeURIComponent(taskId)}`,
    );
  }

  cancelAnalysisTask(
    taskId: string,
  ): Observable<{ task_id?: string; status: string; message?: string }> {
    return this.http.post<{ task_id?: string; status: string; message?: string }>(
      `${API_URL}/api/cancel/${encodeURIComponent(taskId)}`,
      {},
    );
  }

  autoFetchLyrics(song: {
    artist: string;
    album: string;
    title: string;
  }): Observable<{ lyrics_level: LyricsLevel; changed: boolean }> {
    return this.http.post<{ lyrics_level: LyricsLevel; changed: boolean }>(
      `${this.songUrl(song)}/lyrics/auto-fetch`,
      {},
    );
  }

  listSongs(refresh = false): Observable<SongManifest[]> {
    const url = refresh ? `${API_URL}/api/songs?refresh=true` : `${API_URL}/api/songs`;
    return this.http.get<SongManifest[]>(url).pipe(map((songs) => songs.map(sanitizeManifest)));
  }

  async streamSongs(
    onBatch: (songs: SongManifest[]) => void,
    onStart?: () => void,
    signal?: AbortSignal,
    refresh = false,
  ): Promise<void> {
    const url = refresh
      ? `${API_URL}/api/songs/stream?refresh=true`
      : `${API_URL}/api/songs/stream`;
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) throw new Error(`Could not load songs (${response.status})`);
    onStart?.();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        pending += value ?? '';
        const lines = pending.split('\n');
        pending = done ? '' : (lines.pop() ?? '');
        for (const line of lines) {
          if (line.trim()) {
            const batch = JSON.parse(line) as SongManifest[];
            onBatch(batch.map(sanitizeManifest));
          }
        }
        if (done) return;
      }
    } finally {
      reader.releaseLock();
    }
  }

  saveLyricsTiming(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    offsetMs: number,
  ): Observable<{ offset_ms: number }> {
    return this.http.put<{ offset_ms: number }>(`${this.songUrl(song)}/lyrics-timing`, {
      offset_ms: offsetMs,
    });
  }

  autoSyncLyrics(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    options: { apply?: boolean; force?: boolean; max_search_ms?: number } = {},
  ): Observable<LyricsAutoSyncResult> {
    return this.http.post<LyricsAutoSyncResult>(`${this.songUrl(song)}/lyrics/auto-sync`, {
      apply: options.apply ?? true,
      force: options.force ?? false,
      max_search_ms: options.max_search_ms ?? 10000,
    });
  }

  updateSongMetadata(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    metadata: SongMetadataUpdate,
  ): Observable<SongManifest> {
    return this.http
      .patch<SongManifest>(`${this.songUrl(song)}/metadata`, metadata)
      .pipe(map(sanitizeManifest));
  }

  uploadSongCover(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    file: File,
  ): Observable<{ cover_url: string | null }> {
    const body = new FormData();
    body.append('file', file);
    return this.http.put<{ cover_url: string | null }>(`${this.songUrl(song)}/cover`, body);
  }

  searchSongCovers(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    query: { artist?: string; album?: string; title?: string; limit?: number } = {},
  ): Observable<{ candidates: CoverCandidate[] }> {
    return this.http.post<{ candidates: CoverCandidate[] }>(
      `${this.songUrl(song)}/cover/search`,
      query,
    );
  }

  applySongCover(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    url: string,
  ): Observable<{ cover_url: string | null }> {
    return this.http.put<{ cover_url: string | null }>(`${this.songUrl(song)}/cover/apply`, {
      url,
    });
  }

  deleteSongCover(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<{ cover_url: null }> {
    return this.http.delete<{ cover_url: null }>(`${this.songUrl(song)}/cover`);
  }

  uploadSongLyrics(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    file: File,
  ): Observable<{ name: string; lyrics_level: LyricsLevel }> {
    const body = new FormData();
    body.append('file', file);
    return this.http.post<{ name: string; lyrics_level: LyricsLevel }>(
      `${this.songUrl(song)}/lyrics`,
      body,
    );
  }

  refetchSongLyrics(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    mode: LyricsFetchMode = 'auto',
  ): Observable<LyricsCandidate> {
    return this.http.post<LyricsCandidate>(`${this.songUrl(song)}/lyrics/refetch`, { mode });
  }

  applySongLyrics(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
    lyrics: Pick<LyricsCandidate, 'format' | 'content'>,
  ): Observable<{ name: string; lyrics_level: LyricsLevel }> {
    return this.http.put<{ name: string; lyrics_level: LyricsLevel }>(
      `${this.songUrl(song)}/lyrics/apply`,
      lyrics,
    );
  }

  deleteSongLyrics(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<{ lyrics_level: LyricsLevel }> {
    return this.http.delete<{ lyrics_level: LyricsLevel }>(`${this.songUrl(song)}/lyrics`);
  }

  analyzeSongReplayGain(
    song: Pick<SongManifest, 'artist' | 'album' | 'title'>,
  ): Observable<Pick<SongManifest, 'replaygain_track_gain' | 'replaygain_track_peak'>> {
    return this.http.post<Pick<SongManifest, 'replaygain_track_gain' | 'replaygain_track_peak'>>(
      `${this.songUrl(song)}/replaygain/analyze`,
      {},
    );
  }

  deleteSong(song: Pick<SongManifest, 'artist' | 'album' | 'title'>): Observable<{ message: string }> {
    return this.http.delete<{ message: string }>(this.songUrl(song));
  }

  private songUrl(song: Pick<SongManifest, 'artist' | 'album' | 'title'>): string {
    return `${API_URL}/api/songs/${encodeURIComponent(song.artist)}/${encodeURIComponent(song.album)}/${encodeURIComponent(song.title)}`;
  }

  startBatchMidiRealign(
    resetTracks = true,
  ): Observable<{ task_id: string; status: string }> {
    return this.http.post<{ task_id: string; status: string }>(
      `${API_URL}/api/batch/midi-realign`,
      { reset_tracks: resetTracks },
    );
  }
}

const songIdentity = (song: Pick<SongManifest, 'artist' | 'album' | 'title'>): string =>
  `${song.artist}\u0000${song.album}\u0000${song.title}`;