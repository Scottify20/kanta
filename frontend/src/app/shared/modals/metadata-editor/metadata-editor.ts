import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  NgZone,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideArrowLeftRight,
  LucideBan,
  LucideCheck,
  LucideChevronDown,
  LucideDownload,
  LucideFileText,
  LucideHeadphones,
  LucideImage,
  LucideInfo,
  LucideLayers,
  LucideMic,
  LucideMusic,
  LucidePause,
  LucidePlay,
  LucideRefreshCw,
  LucideRotateCcw,
  LucideSearch,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideSquare,
  LucideTag,
  LucideTrash2,
  LucideUpload,
  LucideVolume2,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';
import { firstValueFrom } from 'rxjs';

import { InfoTip } from '../../ui/info-tip/info-tip';
import { ModalShell } from '../../ui/modal-shell/modal-shell';
import { StemSplitHintPill } from '../../ui/stem-split-hint-pill/stem-split-hint-pill';
import { Tooltip } from '../../directives/tooltip.directive';
import { AudioPlayerService } from '../../../core/audio/audio-player.service';
import { PitchGuideService } from '../../../core/audio/pitch-guide.service';
import { LayoutService } from '../../../core/shell/layout.service';
import {
  CatalogService,
  SongRef,
  songCover,
  songKey,
} from '../../../core/catalog/catalog.service';
import { CatalogToolsService } from '../../../core/catalog/catalog-tools.service';
import { MelodyGuideSynthService } from '../../../core/audio/melody-guide-synth.service';
import { MidiKaraokePlayerService } from '../../../core/audio/midi-karaoke-player.service';
import {
  MelodyGuide,
  MetadataSearchCandidate,
  MidiMelodyLayer,
  MidiTrackCandidate,
  SongManifest,
  SongMetadataUpdate,
  SongTarget,
  SongsService,
  StudioMatchHint,
  hasKaraokeStems,
  hasVocalRange,
  hasVocalStem,
  resolveMidiBandKeyCompensation,
  resolveSongMidiMelodyChannels,
  resolveSongMidiMutedChannels,
  songAlbum,
  songArtist,
  songTitle,
} from '../../../core/api/songs.service';
import { ToastService } from '../../../core/shell/toast.service';
import { sizedImageUrl } from '../../util/image-url';
import { ArtistPhotoPanel } from './artist-photo-panel';
import { CoverDropZone } from './cover-drop-zone';
import { LyricsFilesPanel } from './lyrics-files-panel';
import { ProcessingInfoPanel } from './processing-info-panel';
import { ReplaygainPanel } from './replaygain-panel';
import { SongEditorTasksService } from '../../../core/catalog/song-editor-tasks.service';

export type EditorTabId = 'details' | 'cover' | 'lyrics' | 'audio' | 'info';
export type LookupSourceId = 'itunes' | 'deezer' | 'musicbrainz';
export type LookupFieldId =
  | 'title'
  | 'artist'
  | 'album'
  | 'album_artist'
  | 'genre'
  | 'year'
  | 'track_number'
  | 'disc_number'
  | 'cover';

export type BatchFieldKey =
  | 'artist'
  | 'album'
  | 'album_artist'
  | 'genre'
  | 'language'
  | 'year'
  | 'composer'
  | 'comment'
  | 'musical_key'
  | 'bpm';

export interface MetadataDraft {
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  year: string;
  genre: string;
  language: string;
  track_number: number | null;
  disc_number: number | null;
  comment: string;
  composer: string;
  bpm: number | null;
  musical_key: string;
  replaygain_track_gain: string;
  replaygain_track_peak: string;
  replaygain_album_gain: string;
  replaygain_album_peak: string;
}

export interface BatchFieldState {
  value: string;
  mixed: boolean;
  touched: boolean;
  clear: boolean;
}

interface EditorTabDef {
  id: EditorTabId;
  label: string;
}

interface MusicalKeyOption {
  key: string;
  camelot: string;
  mode: 'Major' | 'Minor';
}

interface IndicatorRect {
  x: number;
  width: number;
  ready: boolean;
}

interface MidiTracksResponse {
  file: string;
  verdict: string;
  melody_disabled?: boolean;
  selected_track: number | null;
  selected_channel: number | null;
  selected_tracks?: number[];
  selected_channels?: number[];
  selected_layers?: MidiMelodyLayer[];
  muted_channels?: number[];
  candidates: MidiTrackCandidate[];
}

let pendingInitialTab: EditorTabId | null = null;

/** Requests a one-shot initial tab for the next Single-Song Metadata Editor open (e.g. 'cover'). */
export function requestEditorInitialTab(tab: EditorTabId): void {
  pendingInitialTab = tab;
}

function consumeEditorInitialTab(): EditorTabId | null {
  const next = pendingInitialTab;
  pendingInitialTab = null;
  return next;
}

const EDITOR_TABS: readonly EditorTabDef[] = [
  { id: 'details', label: 'Details' },
  { id: 'cover', label: 'Artwork' },
  { id: 'lyrics', label: 'Lyrics' },
  { id: 'audio', label: 'Audio' },
  { id: 'info', label: 'Info' },
];

const LOOKUP_SOURCES: readonly { id: LookupSourceId; label: string }[] = [
  { id: 'itunes', label: 'iTunes' },
  { id: 'deezer', label: 'Deezer' },
  { id: 'musicbrainz', label: 'MusicBrainz' },
];

const LOOKUP_FIELD_LABELS: readonly { id: LookupFieldId; label: string }[] = [
  { id: 'title', label: 'Title' },
  { id: 'artist', label: 'Artist' },
  { id: 'album', label: 'Album' },
  { id: 'album_artist', label: 'Album artist' },
  { id: 'genre', label: 'Genre' },
  { id: 'year', label: 'Year' },
  { id: 'track_number', label: 'Track #' },
  { id: 'disc_number', label: 'Disc #' },
  { id: 'cover', label: 'Cover art' },
];

const COMMON_LANGUAGES: readonly string[] = [
  'English',
  'Tagalog',
  'Taglish',
  'Cebuano',
  'Ilocano',
  'Kapampangan',
  'Hiligaynon',
  'Japanese',
  'Korean',
  'Spanish',
  'Chinese',
];

const MUSICAL_KEY_OPTIONS: readonly MusicalKeyOption[] = [
  { key: 'B', camelot: '1B', mode: 'Major' },
  { key: 'F#', camelot: '2B', mode: 'Major' },
  { key: 'Db', camelot: '3B', mode: 'Major' },
  { key: 'Ab', camelot: '4B', mode: 'Major' },
  { key: 'Eb', camelot: '5B', mode: 'Major' },
  { key: 'Bb', camelot: '6B', mode: 'Major' },
  { key: 'F', camelot: '7B', mode: 'Major' },
  { key: 'C', camelot: '8B', mode: 'Major' },
  { key: 'G', camelot: '9B', mode: 'Major' },
  { key: 'D', camelot: '10B', mode: 'Major' },
  { key: 'A', camelot: '11B', mode: 'Major' },
  { key: 'E', camelot: '12B', mode: 'Major' },
  { key: 'Abm', camelot: '1A', mode: 'Minor' },
  { key: 'Ebm', camelot: '2A', mode: 'Minor' },
  { key: 'Bbm', camelot: '3A', mode: 'Minor' },
  { key: 'Fm', camelot: '4A', mode: 'Minor' },
  { key: 'Cm', camelot: '5A', mode: 'Minor' },
  { key: 'Gm', camelot: '6A', mode: 'Minor' },
  { key: 'Dm', camelot: '7A', mode: 'Minor' },
  { key: 'Am', camelot: '8A', mode: 'Minor' },
  { key: 'Em', camelot: '9A', mode: 'Minor' },
  { key: 'Bm', camelot: '10A', mode: 'Minor' },
  { key: 'F#m', camelot: '11A', mode: 'Minor' },
  { key: 'C#m', camelot: '12A', mode: 'Minor' },
];

const ENHARMONIC_ALIASES: Record<string, string> = {
  cb: 'b',
  gb: 'f#',
  'c#': 'db',
  'g#': 'ab',
  'd#': 'eb',
  'a#': 'bb',
  'g#m': 'abm',
  'd#m': 'ebm',
  'a#m': 'bbm',
  gbm: 'f#m',
  dbm: 'c#m',
};

const LAYER_ROLE_LABELS: Record<string, string> = {
  primary: 'Primary',
  unison_double: 'Double',
  complementary: 'Duet / Split',
  harmony_double: 'Harmony',
  named_layer: 'Vocal layer',
  manual_layer: 'Layer',
};

const BATCH_KEYS: readonly BatchFieldKey[] = [
  'artist',
  'album',
  'album_artist',
  'genre',
  'language',
  'year',
  'composer',
  'comment',
  'musical_key',
  'bpm',
];

function trackKey(track: number, channel: number): string {
  return `${track}:${channel}`;
}

function formatMelodySource(
  guide: MelodyGuide | null,
  hasGuide: boolean,
  sourceHint?: string | null,
  melodyDisabled = false,
): string {
  if (melodyDisabled) return 'Backing only';
  if (!hasGuide) return 'None';
  const src = guide?.source || sourceHint || '';
  if (src === 'midi_karaoke_aligned') return 'MIDI Aligned';
  if (src === 'midi_karaoke') return 'MIDI Native';
  if (src === 'midi_upload') return 'Custom MIDI';
  return 'Symbolic MIDI';
}

function draftFromManifest(song: SongManifest): MetadataDraft {
  return {
    title: songTitle(song),
    artist: songArtist(song),
    album: songAlbum(song),
    album_artist: song.album_artist ?? '',
    year: song.year == null ? '' : String(song.year),
    genre: song.genre ?? '',
    language: song.language ?? '',
    track_number: typeof song.track_number === 'number' ? song.track_number : null,
    disc_number: typeof song.disc_number === 'number' ? song.disc_number : null,
    comment: song.comment ?? '',
    composer: song.composer ?? '',
    bpm: typeof song.bpm === 'number' ? Math.round(song.bpm * 10) / 10 : null,
    musical_key: song.musical_key ?? '',
    replaygain_track_gain:
      song.replaygain_track_gain == null ? '' : String(song.replaygain_track_gain),
    replaygain_track_peak:
      song.replaygain_track_peak == null ? '' : String(song.replaygain_track_peak),
    replaygain_album_gain:
      song.replaygain_album_gain == null ? '' : String(song.replaygain_album_gain),
    replaygain_album_peak:
      song.replaygain_album_peak == null ? '' : String(song.replaygain_album_peak),
  };
}

function buildBatchFields(songs: readonly SongManifest[]): Record<BatchFieldKey, BatchFieldState> {
  const readVal = (s: SongManifest, key: BatchFieldKey): string => {
    switch (key) {
      case 'artist':
        return songArtist(s);
      case 'album':
        return songAlbum(s);
      case 'album_artist':
        return s.album_artist ?? '';
      case 'genre':
        return s.genre ?? '';
      case 'language':
        return s.language ?? '';
      case 'year':
        return s.year == null ? '' : String(s.year);
      case 'composer':
        return s.composer ?? '';
      case 'comment':
        return s.comment ?? '';
      case 'musical_key':
        return s.musical_key ?? '';
      case 'bpm':
        return typeof s.bpm === 'number' ? String(Math.round(s.bpm * 10) / 10) : '';
    }
  };

  const result = {} as Record<BatchFieldKey, BatchFieldState>;
  for (const key of BATCH_KEYS) {
    const vals = songs.map((s) => readVal(s, key));
    const first = vals[0] ?? '';
    const allSame = vals.every((v) => v === first);
    result[key] = {
      value: allSame ? first : '',
      mixed: !allSame,
      touched: false,
      clear: false,
    };
  }
  return result;
}

function parseOptionalInt(raw: string | number | null): number | null {
  if (raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function parseOptionalFloat(raw: string | number | null): number | null {
  if (raw === null || raw === '') return null;
  const cleaned = typeof raw === 'string' ? raw.replace(/dB/gi, '').trim() : String(raw);
  if (!cleaned) return null;
  const n = Number.parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

function draftsEqual(a: MetadataDraft, b: MetadataDraft): boolean {
  return (Object.keys(a) as (keyof MetadataDraft)[]).every((k) => a[k] === b[k]);
}

function extractSavedTrackKeys(
  info: MidiTracksResponse | null,
  manifest: SongManifest | null,
): string[] {
  if (info?.melody_disabled || manifest?.midi_melody_disabled) {
    return [];
  }
  const keys = new Set<string>();
  const layers = info?.selected_layers ?? manifest?.midi_melody_layers ?? [];
  if (layers.length) {
    for (const layer of layers) {
      keys.add(trackKey(layer.track, layer.channel));
    }
    return Array.from(keys);
  }
  const candList = info?.candidates ?? [];
  const savedChannels = info?.selected_channels ?? manifest?.midi_melody_channels ?? [];
  if (candList.length && savedChannels.length) {
    const cSet = new Set(savedChannels);
    for (const cand of candList) {
      if (!cand.is_percussion && cand.channel !== 9 && cSet.has(cand.channel)) {
        keys.add(trackKey(cand.track, cand.channel));
      }
    }
    if (keys.size) return Array.from(keys);
  }
  const trk = info?.selected_track ?? manifest?.midi_melody_track;
  const ch = info?.selected_channel ?? manifest?.midi_melody_channel;
  if (typeof trk === 'number' && typeof ch === 'number' && ch !== 9) {
    keys.add(trackKey(trk, ch));
  }
  return Array.from(keys);
}

function extractSavedMuted(
  info: MidiTracksResponse | null,
  manifest: SongManifest | null,
): number[] {
  const raw = info?.muted_channels ?? manifest?.midi_muted_channels ?? [];
  const valid = new Set<number>();
  for (const ch of raw) {
    if (typeof ch === 'number' && Number.isInteger(ch) && ch >= 0 && ch <= 15) {
      valid.add(ch);
    }
  }
  return Array.from(valid).sort((a, b) => a - b);
}

@Component({
  selector: 'app-metadata-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    InfoTip,
    ModalShell,
    StemSplitHintPill,
    Tooltip,
    ArtistPhotoPanel,
    CoverDropZone,
    LyricsFilesPanel,
    ReplaygainPanel,
    ProcessingInfoPanel,
    LucideArrowLeftRight,
    LucideBan,
    LucideCheck,
    LucideChevronDown,
    LucideDownload,
    LucideFileText,
    LucideHeadphones,
    LucideImage,
    LucideInfo,
    LucideLayers,
    LucideMic,
    LucideMusic,
    LucidePause,
    LucidePlay,
    LucideRefreshCw,
    LucideRotateCcw,
    LucideSearch,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideSquare,
    LucideTag,
    LucideTrash2,
    LucideUpload,
    LucideVolume2,
    LucideVolumeX,
    LucideX,
  ],
  templateUrl: './metadata-editor.html',
  styleUrl: './metadata-editor.scss',
})
export class MetadataEditor {
  readonly songs = input<SongManifest[]>([]);
  readonly song = input<SongManifest | null>(null);
  readonly closed = output<void>();
  readonly saved = output<SongManifest>();
  readonly batchSaved = output<{ pairs: { previous: SongRef; updated: SongManifest }[] }>();
  readonly promoted = output<{ removed: SongRef; studio: SongManifest }>();

  private readonly songsService = inject(SongsService);
  private readonly library = inject(CatalogService);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly pitchGuide = inject(PitchGuideService);
  private readonly melodySynth = inject(MelodyGuideSynthService);
  private readonly midiPlayer = inject(MidiKaraokePlayerService);
  private readonly layout = inject(LayoutService);
  private readonly toast = inject(ToastService);
  private readonly tasks = inject(SongEditorTasksService);
  readonly batchTools = inject(CatalogToolsService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  private readonly tabBarEl = viewChild<ElementRef<HTMLElement>>('tabBarEl');
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('tabBtn');
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');

  readonly tabs = EDITOR_TABS;
  readonly lookupSources = LOOKUP_SOURCES;
  readonly lookupFieldLabels = LOOKUP_FIELD_LABELS;
  readonly musicalKeyOptions = MUSICAL_KEY_OPTIONS;

  readonly targetSongs = computed<SongManifest[]>(() => {
    const list = this.songs();
    if (list.length > 0) return list;
    const single = this.song();
    return single ? [single] : [];
  });
  readonly isBatchMode = computed(() => this.targetSongs().length > 1);

  readonly languageSuggestions = computed<string[]>(() => {
    const catalog = this.library.catalogLanguages().map((c) => c.language);
    return Array.from(new Set([...catalog, ...COMMON_LANGUAGES]));
  });

  readonly activeTab = signal<EditorTabId>(
    this.tasks.consumeInitialTab() ?? consumeEditorInitialTab() ?? 'details',
  );
  readonly indicator = signal<IndicatorRect>({ x: 0, width: 0, ready: false });
  readonly indicatorAnimated = signal(false);
  readonly indicatorTransform = computed(() => `translate3d(${this.indicator().x}px, 0, 0)`);
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);

  // Single-song manifest & MIDI state
  readonly manifest = signal<SongManifest | null>(null);
  readonly melodyGuideInfo = signal<MelodyGuide | null>(null);
  readonly midiTracksInfo = signal<MidiTracksResponse | null>(null);
  readonly selectedMidiTrackKeys = signal<string[]>([]);
  readonly selectedMutedChannels = signal<number[]>([]);
  readonly loadingMidiTracks = signal(false);
  readonly confirmDetachMidi = signal(false);

  // Seekable multi-layer MIDI preview state (Solo is audition-only; Mute persists to playback!)
  readonly previewSoloChannel = signal<number | null>(null);
  readonly previewActive = computed(() => this.midiPlayer.layerPreviewActive());
  readonly previewPlaying = computed(
    () => this.midiPlayer.layerPreviewActive() && this.midiPlayer.isPlaying(),
  );
  readonly previewCurrentTime = computed(() =>
    this.midiPlayer.layerPreviewActive() ? this.midiPlayer.currentTime() : 0,
  );
  readonly previewDuration = computed(() => {
    if (this.midiPlayer.layerPreviewActive() && this.midiPlayer.duration() > 0) {
      return this.midiPlayer.duration();
    }
    return this.manifest()?.midi_duration_seconds ?? this.manifest()?.duration_seconds ?? 0;
  });
  readonly previewProgressPct = computed(() => {
    const dur = this.previewDuration();
    return dur > 0 ? Math.min(100, Math.max(0, (this.previewCurrentTime() / dur) * 100)) : 0;
  });

  // Sub-panel live busy states (for non-cancelling tab dots)
  readonly coverBusy = signal(false);
  readonly artistPhotoBusy = signal(false);
  readonly lyricsBusy = signal(false);

  // Online metadata search state (Details tab)
  readonly lookupOpen = signal(false);
  readonly lookupArtist = signal('');
  readonly lookupTitle = signal('');
  readonly lookupAlbum = signal('');
  readonly lookupEnabledSources = signal<Record<LookupSourceId, boolean>>({
    itunes: true,
    deezer: true,
    musicbrainz: true,
  });
  readonly searchingMetadata = signal(false);
  readonly metadataSearched = signal(false);
  readonly metadataCandidates = signal<MetadataSearchCandidate[]>([]);
  readonly selectedCandidate = signal<MetadataSearchCandidate | null>(null);
  readonly selectedLookupFields = signal<Record<LookupFieldId, boolean>>({
    title: true,
    artist: true,
    album: true,
    album_artist: true,
    genre: true,
    year: true,
    track_number: true,
    disc_number: true,
    cover: true,
  });
  readonly lookupError = signal('');

  // Reactive MIDI -> Studio match hint state
  readonly studioMatchHint = signal<StudioMatchHint | null>(null);
  readonly checkingStudioMatch = signal(false);

  // Batch multi-song editor state & streaming progress (persisted across close via SongEditorTasksService)
  readonly batchFields = signal<Record<BatchFieldKey, BatchFieldState>>(buildBatchFields([]));
  readonly batchShowTrackList = signal(false);
  readonly batchProgress = computed(() => this.tasks.batchEditState().progress);

  readonly baseline = signal<MetadataDraft>(
    draftFromManifest({
      artist: '',
      album: '',
      title: '',
      stems: [],
      lyrics: [],
      covers: [],
      master: null,
    }),
  );
  readonly draft = signal<MetadataDraft>(this.baseline());

  readonly leaving = signal(false);
  readonly confirmClose = signal(false);
  readonly keyPickerOpen = signal(false);
  private readonly savingSingle = signal(false);
  readonly saving = computed(() =>
    this.isBatchMode() ? this.tasks.batchEditState().running : this.savingSingle(),
  );

  // Root-backed task states so progress survives closing & reopening the Metadata Editor
  readonly analyzingVocalRange = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'vocal-range'),
  );
  readonly analyzingAll = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'analyze-all'),
  );
  readonly splittingKaraokeStems = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'karaoke-split'),
  );
  readonly swappingVocals = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'swap-vocals'),
  );
  readonly showStemSplitHint = computed(
    () =>
      this.karaokeStemsAvailable() &&
      this.pitchGuide.isStemSplitHintVisibleForSong(this.manifest()),
  );
  readonly analyzingMusicalKey = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'musical-key'),
  );
  readonly analyzingBpm = computed(() => this.tasks.isTaskRunning(this.manifest(), 'bpm'));
  readonly analyzingReplayGain = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'replaygain'),
  );
  readonly uploadingMelody = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'midi-upload'),
  );
  readonly deletingMelody = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'melody-clear'),
  );
  readonly selectingMidiTrack = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'midi-layers'),
  );
  readonly detachingMidi = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'midi-detach'),
  );
  readonly promotingMidi = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'promote-midi'),
  );
  readonly applyingLookupCover = computed(() =>
    this.tasks.isTaskRunning(this.manifest(), 'cover'),
  );

  readonly saveStatus = signal('');
  readonly error = signal('');
  readonly vocalRangeError = signal('');
  readonly karaokeSplitError = signal('');
  readonly midiError = signal('');
  readonly musicalKeyError = signal('');
  readonly bpmError = signal('');

  readonly headerThumbUrl = computed(() => {
    if (this.isBatchMode()) {
      const firstCover = this.targetSongs().map(songCover).find(Boolean) ?? null;
      return firstCover ? sizedImageUrl(firstCover, 128) : null;
    }
    const m = this.manifest();
    const raw = m ? songCover(m) : null;
    return raw ? sizedImageUrl(raw, 128) : null;
  });

  readonly headerTitle = computed(() => {
    if (this.isBatchMode()) {
      return `Edit ${this.targetSongs().length} songs`;
    }
    const m = this.manifest();
    return m ? songTitle(m) : '';
  });

  readonly headerSubtitle = computed(() => {
    if (this.isBatchMode()) {
      const songs = this.targetSongs();
      const midi = songs.filter((s) => s.is_midi_only).length;
      const hybrid = songs.filter((s) => s.has_midi_karaoke && !s.is_midi_only).length;
      const studio = songs.length - midi - hybrid;
      const parts: string[] = [];
      if (studio > 0) parts.push(`${studio} studio`);
      if (hybrid > 0) parts.push(`${hybrid} hybrid`);
      if (midi > 0) parts.push(`${midi} MIDI`);
      return parts.join(' · ') || `${songs.length} selected`;
    }
    const m = this.manifest();
    if (!m) return '';
    return `${songArtist(m)} · ${songAlbum(m)}`;
  });

  readonly isMidiOnly = computed(() => !this.isBatchMode() && this.manifest()?.is_midi_only === true);
  readonly hasMidiKaraoke = computed(
    () => !this.isBatchMode() && this.manifest()?.has_midi_karaoke === true,
  );
  readonly isHybridMidi = computed(() => this.hasMidiKaraoke() && !this.isMidiOnly());

  readonly midiMelodyDisabled = computed(
    () =>
      this.midiTracksInfo()?.melody_disabled === true ||
      this.manifest()?.midi_melody_disabled === true ||
      (this.hasMidiKaraoke() &&
        resolveSongMidiMelodyChannels(this.manifest()).length === 0 &&
        this.savedMidiTrackKeys().length === 0),
  );

  readonly batchHasStudioSongs = computed(() =>
    this.targetSongs().some((s) => !s.is_midi_only),
  );
  readonly batchAnalysisMissingOnly = signal(true);
  readonly batchAnyToolRunning = computed(
    () =>
      this.batchTools.analysisRunning() ||
      this.batchTools.lyricsRunning() ||
      this.batchTools.metadataRunning(),
  );

  readonly batchDirty = computed(() => {
    const fields = this.batchFields();
    return BATCH_KEYS.some((k) => fields[k].touched || fields[k].clear);
  });

  readonly dirty = computed(() =>
    this.isBatchMode() ? this.batchDirty() : !draftsEqual(this.draft(), this.baseline()),
  );

  readonly anyAnalyzing = computed(
    () =>
      this.analyzingVocalRange() ||
      this.analyzingAll() ||
      this.splittingKaraokeStems() ||
      this.swappingVocals() ||
      this.analyzingMusicalKey() ||
      this.analyzingBpm() ||
      this.analyzingReplayGain() ||
      this.uploadingMelody() ||
      this.deletingMelody() ||
      this.selectingMidiTrack() ||
      this.detachingMidi(),
  );

  readonly detailsBusy = computed(
    () =>
      this.saving() ||
      this.searchingMetadata() ||
      this.applyingLookupCover() ||
      this.promotingMidi(),
  );

  readonly anyTabBusy = computed(
    () =>
      this.detailsBusy() ||
      this.coverBusy() ||
      this.artistPhotoBusy() ||
      this.lyricsBusy() ||
      this.anyAnalyzing(),
  );

  readonly vocalStemAvailable = computed(() => {
    const m = this.manifest();
    return m ? hasVocalStem(m) : false;
  });

  readonly karaokeStemsAvailable = computed(() => {
    const m = this.manifest();
    return m ? hasKaraokeStems(m) : false;
  });

  readonly vocalRangeAvailable = computed(() => {
    const m = this.manifest();
    return m ? hasVocalRange(m) : false;
  });

  readonly vocalToneBadge = computed(() => {
    const hz = this.manifest()?.vocal_formant_hz;
    if (typeof hz !== 'number' || !Number.isFinite(hz) || hz < 900 || hz > 2400) return null;
    const label = hz < 1480 ? 'Warm' : hz > 1660 ? 'Bright' : 'Balanced';
    return `${label} · ${Math.round(hz)} Hz`;
  });

  readonly melodyGuideAvailable = computed(() => this.manifest()?.has_melody_guide === true);

  readonly melodySourceLabel = computed(() =>
    formatMelodySource(
      this.melodyGuideInfo(),
      this.melodyGuideAvailable(),
      this.manifest()?.melody_source,
      this.midiMelodyDisabled(),
    ),
  );

  readonly melodyNoteCountLabel = computed(() => {
    const info = this.melodyGuideInfo();
    if (!this.melodyGuideAvailable() || !info) return '—';
    return String(info.notes?.length ?? 0);
  });

  readonly melodyMidiDownloadUrl = computed(() => {
    const m = this.manifest();
    return m && this.melodyGuideAvailable() ? this.songsService.getSongMelodyMidiUrl(m) : null;
  });

  readonly midiChannelLabel = computed(() => {
    if (this.midiMelodyDisabled()) return 'None (Backing only)';
    const channels = resolveSongMidiMelodyChannels(this.manifest());
    if (!channels.length) return 'Backing only';
    return channels.length === 1
      ? `Ch ${channels[0] + 1}`
      : `Ch ${channels.map((c) => c + 1).join(', ')}`;
  });

  readonly midiAlignmentLabel = computed(() => {
    const align = this.manifest()?.midi_alignment;
    if (!align || align.method === 'none') {
      return this.isMidiOnly() ? 'Native' : 'Unaligned';
    }
    const pct = Math.round((align.confidence ?? 0) * 100);
    if (align.method === 'lyric_anchors') return `Lyrics (${pct}%)`;
    if (align.method === 'vocal_pitch_chroma') return `Audio (${pct}%)`;
    if (align.method === 'vocal_envelope') return `Envelope (${pct}%)`;
    return `${pct}%`;
  });

  readonly midiKeyShiftLabel = computed(() => {
    const align = this.manifest()?.midi_alignment;
    if (!align || align.method === 'none') return '—';
    const st = resolveMidiBandKeyCompensation(align);
    return st === 0 ? '0 st' : `${st > 0 ? '+' : ''}${st} st`;
  });

  readonly midiCandidates = computed(() => this.midiTracksInfo()?.candidates ?? []);

  readonly savedMidiTrackKeys = computed(() =>
    extractSavedTrackKeys(this.midiTracksInfo(), this.manifest()),
  );

  readonly savedMutedChannels = computed(() =>
    extractSavedMuted(this.midiTracksInfo(), this.manifest()),
  );

  readonly midiTrackSelectionDirty = computed(() => {
    const a = [...this.selectedMidiTrackKeys()].sort();
    const b = [...this.savedMidiTrackKeys()].sort();
    return a.length !== b.length || a.some((val, idx) => val !== b[idx]);
  });

  readonly midiMutedChannelsDirty = computed(() => {
    const a = [...this.selectedMutedChannels()].sort((x, y) => x - y);
    const b = [...this.savedMutedChannels()].sort((x, y) => x - y);
    return a.length !== b.length || a.some((val, idx) => val !== b[idx]);
  });

  readonly midiLayersDirty = computed(
    () => this.midiTrackSelectionDirty() || this.midiMutedChannelsDirty(),
  );

  readonly midiLayerRoleByKey = computed(() => {
    const map = new Map<string, string>();
    const layers =
      this.midiTracksInfo()?.selected_layers ?? this.manifest()?.midi_melody_layers ?? [];
    for (const layer of layers) {
      map.set(trackKey(layer.track, layer.channel), LAYER_ROLE_LABELS[layer.role] ?? 'Layer');
    }
    return map;
  });

  readonly lyricsLevelLabel = computed(() => {
    const level = this.manifest()?.lyrics_level;
    if (level === 'word') return 'Word';
    if (level === 'line') return 'Line';
    return 'None';
  });

  readonly analysisAudioAvailable = computed(() => {
    const m = this.manifest();
    return !!m && !m.is_midi_only && (!!m.master || (m.stems?.length ?? 0) > 0);
  });

  readonly camelotCode = computed(() => {
    const raw = this.draft().musical_key.trim().toLowerCase().replace(/\s+/g, '');
    if (!raw) return null;
    const normalized = ENHARMONIC_ALIASES[raw] ?? raw;
    return (
      MUSICAL_KEY_OPTIONS.find((opt) => opt.key.toLowerCase() === normalized)?.camelot ?? null
    );
  });

  readonly selectedLookupFieldCount = computed(() => {
    const cand = this.selectedCandidate();
    if (!cand) return 0;
    const flags = this.selectedLookupFields();
    return LOOKUP_FIELD_LABELS.filter(
      (f) => flags[f.id] && this.candidateFieldValue(cand, f.id) !== null,
    ).length;
  });

  private loadedIdentity = '';
  private loadedBatchSignature = '';
  private lastHandledTaskUpdateSeq = this.tasks.lastSongUpdate()?.seq ?? 0;
  private melodyInfoSeq = 0;
  private midiTracksSeq = 0;
  private studioMatchSeq = 0;
  private studioMatchTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private hasPositionedIndicator = false;
  private destroyed = false;

  constructor() {
    if (!this.layout.queuePinned()) {
      this.layout.setQueueHovered(false);
    }

    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.stopMidiLayerPreview();
      if (this.closeTimer) {
        clearTimeout(this.closeTimer);
        this.closeTimer = null;
      }
      if (this.studioMatchTimer) clearTimeout(this.studioMatchTimer);
    });

    // Sync live updates from background tasks back into the open editor immediately.
    effect(() => {
      const update = this.tasks.lastSongUpdate();
      if (!update || update.seq === this.lastHandledTaskUpdateSeq) return;
      this.lastHandledTaskUpdateSeq = update.seq;

      untracked(() => {
        const cur = this.manifest();
        if (!cur || this.isBatchMode()) return;
        const curKey = songKey(cur);
        if (curKey !== update.previousKey && curKey !== songKey(update.updated)) return;

        this.applyManifest(
          update.updated,
          false,
          update.syncFields as (keyof MetadataDraft)[],
        );
        if (this.activeTab() === 'audio') {
          if (update.reloadMelody) {
            if (update.updated.has_melody_guide) {
              void this.loadMelodyGuideInfo(update.updated);
            } else {
              this.melodyGuideInfo.set(null);
            }
            if (update.updated.has_midi_karaoke) {
              void this.loadMidiTracks(update.updated);
            } else {
              this.midiTracksInfo.set(null);
              this.selectedMidiTrackKeys.set([]);
              this.selectedMutedChannels.set([]);
            }
          }
        }
      });
    });

    // Hydrate either Single-Song mode or Batch Multi-Song mode whenever selection changes.
    effect(() => {
      const list = this.targetSongs();
      if (!list.length) return;

      if (list.length > 1) {
        const sig = list.map((s) => `${s.artist}\u0000${s.album}\u0000${s.title}`).join('|');
        if (sig === this.loadedBatchSignature) return;
        this.loadedBatchSignature = sig;
        this.loadedIdentity = '';
        untracked(() => {
          this.stopMidiLayerPreview();
          this.manifest.set(null);
          this.activeTab.set('details');
          this.batchFields.set(buildBatchFields(list));
          this.batchShowTrackList.set(false);
          this.studioMatchHint.set(null);
          this.lookupOpen.set(false);
          this.saveStatus.set('');
          this.error.set('');
          this.tasks.clearBatchProgress();
        });
        return;
      }

      const incoming = list[0];
      const identity = `${incoming.artist}\u0000${incoming.album}\u0000${incoming.title}`;
      this.loadedBatchSignature = '';
      if (identity === this.loadedIdentity && untracked(() => this.manifest())) {
        const requestedTab = this.tasks.consumeInitialTab() ?? consumeEditorInitialTab();
        if (requestedTab) untracked(() => this.activeTab.set(requestedTab));
        return;
      }
      this.loadedIdentity = identity;
      untracked(() => {
        const requestedTab = this.tasks.consumeInitialTab() ?? consumeEditorInitialTab();
        if (requestedTab) this.activeTab.set(requestedTab);
        this.stopMidiLayerPreview();
        this.melodyGuideInfo.set(null);
        this.midiTracksInfo.set(null);
        this.selectedMidiTrackKeys.set([]);
        this.selectedMutedChannels.set(resolveSongMidiMutedChannels(incoming));
        this.confirmDetachMidi.set(false);
        this.midiError.set('');
        this.studioMatchHint.set(null);
        this.metadataCandidates.set([]);
        this.selectedCandidate.set(null);
        this.metadataSearched.set(false);
        this.lookupError.set('');
        this.seedLookupInputs(incoming);
        this.applyManifest(incoming, true);
        void this.refreshManifestFromServer(incoming, true);
      });
    });

    // Reactive studio-match check whenever a MIDI-only song is open or its artist/title changes.
    effect(() => {
      const isMidi = this.isMidiOnly();
      const artist = this.draft().artist.trim();
      const title = this.draft().title.trim();

      if (this.studioMatchTimer) {
        clearTimeout(this.studioMatchTimer);
        this.studioMatchTimer = null;
      }

      if (!isMidi || !title) {
        untracked(() => {
          this.studioMatchHint.set(null);
          this.checkingStudioMatch.set(false);
        });
        return;
      }

      const seq = ++this.studioMatchSeq;
      untracked(() => this.checkingStudioMatch.set(true));
      this.studioMatchTimer = setTimeout(() => {
        this.studioMatchTimer = null;
        void firstValueFrom(this.songsService.matchStudioForMidi(artist, title))
          .then(({ match }) => {
            if (seq === this.studioMatchSeq) {
              this.studioMatchHint.set(match);
              this.checkingStudioMatch.set(false);
            }
          })
          .catch(() => {
            if (seq === this.studioMatchSeq) {
              this.studioMatchHint.set(null);
              this.checkingStudioMatch.set(false);
            }
          });
      }, 360);
    });

    effect(() => {
      const tab = this.activeTab();
      const m = this.manifest();
      if (tab !== 'audio' || !m || this.isBatchMode()) return;

      untracked(() => {
        if (m.has_melody_guide) {
          void this.loadMelodyGuideInfo(m);
        } else {
          this.melodyGuideInfo.set(null);
        }
        if (m.has_midi_karaoke) {
          void this.loadMidiTracks(m);
        } else {
          this.midiTracksInfo.set(null);
          this.selectedMidiTrackKeys.set([]);
          this.selectedMutedChannels.set([]);
        }
      });
    });

    effect((onCleanup) => {
      if (this.isBatchMode()) return;
      this.activeTab();
      const buttons = this.tabButtons();
      const bar = this.tabBarEl()?.nativeElement;
      if (!bar || !buttons.length) return;

      this.measureIndicator();

      if (typeof ResizeObserver !== 'undefined') {
        let indFrame: number | null = null;
        const scheduleIndicator = (): void => {
          if (indFrame !== null) return;
          indFrame = requestAnimationFrame(() => {
            indFrame = null;
            this.ngZone.run(() => this.measureIndicator());
          });
        };
        const observer = new ResizeObserver(scheduleIndicator);
        this.ngZone.runOutsideAngular(() => {
          observer.observe(bar);
          for (const btn of buttons) observer.observe(btn.nativeElement);
        });
        onCleanup(() => {
          if (indFrame !== null) cancelAnimationFrame(indFrame);
          observer.disconnect();
        });
      }
    });

    effect((onCleanup) => {
      this.activeTab();
      this.manifest();
      this.isBatchMode();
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
  }

  tabIsBusy(tabId: EditorTabId): boolean {
    switch (tabId) {
      case 'details':
        return this.detailsBusy();
      case 'cover':
        return this.coverBusy() || this.artistPhotoBusy();
      case 'lyrics':
        return this.lyricsBusy();
      case 'audio':
        return this.anyAnalyzing();
      default:
        return false;
    }
  }

  onContentScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (this.dirty() && !this.saving() && !this.anyAnalyzing()) {
        if (this.isBatchMode()) void this.saveBatchMetadata();
        else void this.saveMetadata();
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (this.keyPickerOpen()) {
        this.keyPickerOpen.set(false);
        return;
      }
      if (this.confirmClose()) {
        this.confirmClose.set(false);
        return;
      }
      this.requestClose();
    }
  }

  selectTab(tab: EditorTabId): void {
    this.stopMidiLayerPreview();
    this.keyPickerOpen.set(false);
    this.confirmDetachMidi.set(false);
    this.activeTab.set(tab);
    const el = this.scrollHost()?.nativeElement;
    if (el) {
      el.scrollTop = 0;
      this.updateStickyState(el);
    }
  }

  setText(field: keyof MetadataDraft, value: string): void {
    this.draft.update((cur) => ({ ...cur, [field]: value }));
    this.saveStatus.set('');
    this.error.set('');
  }

  setNumber(field: 'track_number' | 'disc_number' | 'bpm', value: string | number | null): void {
    const parsed = value === '' || value === null || value === undefined ? null : Number(value);
    this.draft.update((cur) => ({
      ...cur,
      [field]: parsed !== null && Number.isFinite(parsed) ? parsed : null,
    }));
    this.saveStatus.set('');
    this.error.set('');
  }

  updateReplaygain(event: { field: keyof MetadataDraft; value: string }): void {
    this.setText(event.field, event.value);
  }

  selectMusicalKey(key: string): void {
    this.setText('musical_key', key);
    this.keyPickerOpen.set(false);
  }

  setBatchField(key: BatchFieldKey, value: string): void {
    this.batchFields.update((cur) => ({
      ...cur,
      [key]: { ...cur[key], value, touched: true, clear: false },
    }));
    this.saveStatus.set('');
    this.error.set('');
  }

  toggleBatchFieldClear(key: BatchFieldKey): void {
    if (key === 'artist' || key === 'album') return;
    this.batchFields.update((cur) => {
      const nextClear = !cur[key].clear;
      return {
        ...cur,
        [key]: {
          ...cur[key],
          value: nextClear ? '' : cur[key].value,
          clear: nextClear,
          touched: nextClear,
        },
      };
    });
    this.saveStatus.set('');
    this.error.set('');
  }

  resetBatchField(key: BatchFieldKey): void {
    const initial = buildBatchFields(this.targetSongs())[key];
    this.batchFields.update((cur) => ({ ...cur, [key]: initial }));
  }

  batchSongLabel(s: SongManifest): string {
    return `${songTitle(s)} · ${songArtist(s)}`;
  }

  async saveBatchMetadata(): Promise<void> {
    const targets = this.targetSongs();
    if (targets.length < 2 || this.saving() || !this.batchDirty()) return;

    const fields = this.batchFields();
    const changes: SongMetadataUpdate = {};

    const applyStr = (key: BatchFieldKey, required = false): boolean => {
      const f = fields[key];
      if (!f.touched && !f.clear) return true;
      const trimmed = f.value.trim();
      if (required && !trimmed) {
        this.error.set(`${key === 'artist' ? 'Artist' : 'Album'} cannot be empty.`);
        return false;
      }
      if (key === 'year') {
        if (f.clear || !trimmed) {
          changes.year = null;
        } else {
          const parsedYear = parseOptionalInt(trimmed);
          if (parsedYear === null || parsedYear < 1900 || parsedYear > 2100) {
            this.error.set('Year must be a valid number between 1900 and 2100.');
            return false;
          }
          changes.year = parsedYear;
        }
      } else if (key === 'bpm') {
        if (f.clear || !trimmed) {
          changes.bpm = null;
        } else {
          const parsedBpm = parseOptionalFloat(trimmed);
          if (parsedBpm === null || parsedBpm <= 0) {
            this.error.set('BPM must be a positive number.');
            return false;
          }
          changes.bpm = parsedBpm;
        }
      } else {
        (changes as Record<string, unknown>)[key] = f.clear ? null : trimmed || null;
      }
      return true;
    };

    if (!applyStr('artist', true) || !applyStr('album', true)) return;
    for (const k of [
      'album_artist',
      'genre',
      'language',
      'year',
      'composer',
      'comment',
      'musical_key',
      'bpm',
    ] as const) {
      if (!applyStr(k, false)) return;
    }

    this.error.set('');
    this.saveStatus.set(`Updating 0/${targets.length}…`);

    try {
      const { res, pairs } = await this.tasks.runBatchMetadataSave(targets, changes);
      if (pairs.length) {
        const updatedByKey = new Map(pairs.map((p) => [songKey(p.previous), p.updated]));
        const merged = targets.map((s) => updatedByKey.get(songKey(s)) ?? s);
        this.batchFields.set(buildBatchFields(merged));
      }
      this.saveStatus.set(
        res.failed > 0 ? `Saved ${res.updated} · ${res.failed} failed` : `Updated ${res.updated} songs`,
      );
    } catch (err) {
      this.saveStatus.set('');
      this.error.set(this.extractError(err, 'Could not save batch metadata.'));
    }
  }

  private batchSongTargets(): SongTarget[] {
    return this.targetSongs().map(({ artist, album, title }) => ({ artist, album, title }));
  }

  private batchCovers(): string[] {
    const covers: string[] = [];
    for (const s of this.targetSongs()) {
      const raw = songCover(s);
      const url = raw ? sizedImageUrl(raw, 128) : null;
      if (url && !covers.includes(url)) {
        covers.push(url);
        if (covers.length >= 3) break;
      }
    }
    return covers;
  }

  runBatchAudioAnalysis(saveKaraokeStems = false): void {
    const targets = this.batchSongTargets();
    if (targets.length < 2) return;
    const label = `${targets.length} selected songs`;
    this.batchTools.startAnalysis(
      {
        vocal_range: !saveKaraokeStems,
        musical_key: !saveKaraokeStems && this.batchHasStudioSongs(),
        bpm: !saveKaraokeStems && this.batchHasStudioSongs(),
        replaygain: !saveKaraokeStems && this.batchHasStudioSongs(),
        missing_only: this.batchAnalysisMissingOnly(),
        save_karaoke_stems: saveKaraokeStems,
        songs: targets,
      },
      { toast: true, label, covers: this.batchCovers(), coverCount: targets.length },
    );
  }

  runBatchLyricsFetch(scope: 'missing' | 'upgrade'): void {
    const targets = this.batchSongTargets();
    if (targets.length < 2) return;
    this.batchTools.startBatchLyrics(scope, false, {
      songs: targets,
      feedback: {
        toast: true,
        label: `${targets.length} selected songs`,
        covers: this.batchCovers(),
        coverCount: targets.length,
      },
    });
  }

  runBatchCoverFetch(): void {
    const targets = this.batchSongTargets();
    if (targets.length < 2) return;
    this.batchTools.startBatchCovers(false, false, {
      songs: targets,
      feedback: {
        toast: true,
        label: `${targets.length} selected songs`,
        covers: this.batchCovers(),
        coverCount: targets.length,
      },
    });
  }

  toggleLookupPanel(): void {
    const next = !this.lookupOpen();
    this.lookupOpen.set(next);
    if (next && !this.metadataSearched() && !this.searchingMetadata()) {
      const d = this.draft();
      this.lookupTitle.set(d.title);
      this.lookupArtist.set(d.artist.toLowerCase() === 'unknown artist' ? '' : d.artist);
      const albLow = d.album.toLowerCase();
      this.lookupAlbum.set(albLow === 'unknown album' || albLow === 'midi karaoke' ? '' : d.album);
      void this.searchOnlineMetadata();
    }
  }

  toggleLookupSource(sourceId: LookupSourceId): void {
    this.lookupEnabledSources.update((cur) => {
      const next = { ...cur, [sourceId]: !cur[sourceId] };
      if (!Object.values(next).some(Boolean)) return cur;
      return next;
    });
  }

  async searchOnlineMetadata(): Promise<void> {
    if (this.searchingMetadata()) return;
    const title = this.lookupTitle().trim();
    const artist = this.lookupArtist().trim();
    const album = this.lookupAlbum().trim();
    if (!title && !artist && !album) {
      this.lookupError.set('Enter at least a title, artist, or album.');
      return;
    }

    const sources = LOOKUP_SOURCES.filter((s) => this.lookupEnabledSources()[s.id]).map((s) => s.id);
    this.searchingMetadata.set(true);
    this.lookupError.set('');
    try {
      const { candidates } = await firstValueFrom(
        this.songsService.searchSongMetadata({
          artist,
          title,
          album,
          duration_seconds: this.manifest()?.duration_seconds ?? null,
          sources,
          limit: 12,
        }),
      );
      this.metadataCandidates.set(candidates ?? []);
      this.metadataSearched.set(true);
      const first = candidates?.[0] ?? null;
      this.selectLookupCandidate(first);
    } catch (err) {
      this.lookupError.set(this.extractError(err, 'Online metadata search failed.'));
    } finally {
      this.searchingMetadata.set(false);
    }
  }

  selectLookupCandidate(cand: MetadataSearchCandidate | null): void {
    this.selectedCandidate.set(cand);
    if (!cand) return;
    const hasExistingCover = Boolean(this.manifest()?.cover_url || this.manifest()?.covers?.length);
    this.selectedLookupFields.set({
      title: Boolean(cand.title),
      artist: Boolean(cand.artist),
      album: Boolean(cand.album),
      album_artist: Boolean(cand.album_artist),
      genre: Boolean(cand.genre),
      year: cand.year != null,
      track_number: cand.track_number != null,
      disc_number: cand.disc_number != null,
      cover: Boolean(cand.cover_url) && !hasExistingCover,
    });
  }

  toggleLookupField(field: LookupFieldId): void {
    this.selectedLookupFields.update((cur) => ({ ...cur, [field]: !cur[field] }));
  }

  candidateFieldValue(cand: MetadataSearchCandidate, field: LookupFieldId): string | null {
    switch (field) {
      case 'title':
        return cand.title;
      case 'artist':
        return cand.artist;
      case 'album':
        return cand.album;
      case 'album_artist':
        return cand.album_artist;
      case 'genre':
        return cand.genre;
      case 'year':
        return cand.year != null ? String(cand.year) : null;
      case 'track_number':
        return cand.track_number != null ? String(cand.track_number) : null;
      case 'disc_number':
        return cand.disc_number != null ? String(cand.disc_number) : null;
      case 'cover':
        return cand.cover_url ? 'High-res cover' : null;
    }
  }

  async applySelectedLookup(): Promise<void> {
    const cand = this.selectedCandidate();
    const current = this.manifest();
    if (!cand || !current) return;

    const flags = this.selectedLookupFields();
    this.draft.update((cur) => ({
      ...cur,
      title: flags.title && cand.title ? cand.title : cur.title,
      artist: flags.artist && cand.artist ? cand.artist : cur.artist,
      album: flags.album && cand.album ? cand.album : cur.album,
      album_artist: flags.album_artist && cand.album_artist ? cand.album_artist : cur.album_artist,
      genre: flags.genre && cand.genre ? cand.genre : cur.genre,
      year: flags.year && cand.year != null ? String(cand.year) : cur.year,
      track_number:
        flags.track_number && cand.track_number != null ? cand.track_number : cur.track_number,
      disc_number:
        flags.disc_number && cand.disc_number != null ? cand.disc_number : cur.disc_number,
    }));

    this.lookupOpen.set(false);
    this.saveStatus.set(`Filled from ${cand.source} — click Save changes`);

    if (flags.cover && cand.cover_url && !this.applyingLookupCover()) {
      void this.tasks.applyCoverUrl(current, cand.cover_url, cand.source).catch(() => undefined);
    }
  }

  async promoteToStudioMatch(): Promise<void> {
    const current = this.manifest();
    const match = this.studioMatchHint();
    if (!current || !match || this.promotingMidi()) return;

    this.error.set('');
    try {
      const res = await this.tasks.promoteMidiToStudio(current, match, match.has_midi_karaoke);
      if (this.destroyed) return;
      if (res.song) {
        const removed: SongRef = {
          artist: current.artist,
          album: current.album,
          title: current.title,
        };
        this.studioMatchHint.set(null);
        this.loadedIdentity = `${res.song.artist}\u0000${res.song.album}\u0000${res.song.title}`;
        this.applyManifest(res.song, true);
        this.promoted.emit({ removed, studio: res.song });
      }
    } catch (err) {
      if (this.destroyed) return;
      this.error.set(this.extractError(err, 'Could not merge MIDI into studio track.'));
    }
  }

  midiTrackKey(cand: MidiTrackCandidate): string {
    return trackKey(cand.track, cand.channel);
  }

  isPercussionLayer(cand: MidiTrackCandidate): boolean {
    return Boolean(cand.is_percussion || cand.channel === 9);
  }

  isMidiTrackSelected(cand: MidiTrackCandidate): boolean {
    if (this.isPercussionLayer(cand)) return false;
    return this.selectedMidiTrackKeys().includes(trackKey(cand.track, cand.channel));
  }

  midiTrackRoleLabel(cand: MidiTrackCandidate): string | null {
    return this.midiLayerRoleByKey().get(trackKey(cand.track, cand.channel)) ?? null;
  }

  midiTrackMetaSummary(cand: MidiTrackCandidate): string {
    if (this.isPercussionLayer(cand)) {
      return `${cand.note_count} hits · GM Percussion`;
    }
    const parts = [`${cand.note_count} notes`, `${Math.round(cand.mono * 100)}% mono`];
    if (cand.lyric_sync > 0) {
      parts.push(`${Math.round(cand.lyric_sync * 100)}% lyric sync`);
    }
    return parts.join(' · ');
  }

  formatPreviewTime(seconds: number): string {
    const clamped = Math.max(0, Math.floor(seconds || 0));
    const m = Math.floor(clamped / 60);
    const s = clamped % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  isLayerPersistedMuted(cand: MidiTrackCandidate): boolean {
    return this.selectedMutedChannels().includes(cand.channel);
  }

  isLayerMuted(cand: MidiTrackCandidate): boolean {
    const solo = this.previewSoloChannel();
    if (solo !== null) return solo !== cand.channel;
    return this.isLayerPersistedMuted(cand);
  }

  isLayerSoloed(cand: MidiTrackCandidate): boolean {
    return this.previewSoloChannel() === cand.channel;
  }

  async toggleLayerPreviewPlayback(): Promise<void> {
    const midiUrl = this.manifest()?.midi_url;
    if (!midiUrl) return;
    if (this.audioPlayer.isPlaying()) {
      this.audioPlayer.pause();
    }
    this.midiError.set('');
    try {
      const bus = this.audioPlayer.getAuxBus();
      await this.midiPlayer.toggleLayerPreviewPlayPause(
        midiUrl,
        new Set(this.selectedMutedChannels()),
        this.previewSoloChannel(),
        bus.context,
        bus.input,
      );
    } catch (err) {
      this.stopMidiLayerPreview();
      this.midiError.set(this.extractError(err, 'Could not play MIDI preview.'));
    }
  }

  onLayerPreviewSeek(event: Event): void {
    const target = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(target)) return;
    const mutedSet = new Set(this.selectedMutedChannels());
    const solo = this.previewSoloChannel();
    if (!this.midiPlayer.layerPreviewActive()) {
      const midiUrl = this.manifest()?.midi_url;
      if (!midiUrl) return;
      if (this.audioPlayer.isPlaying()) {
        this.audioPlayer.pause();
      }
      const bus = this.audioPlayer.getAuxBus();
      void this.midiPlayer
        .startLayerPreview(midiUrl, mutedSet, solo, bus.context, bus.input, target)
        .catch(() => undefined);
      return;
    }
    this.midiPlayer.seekLayerPreview(target, mutedSet, solo);
  }

  toggleLayerAudible(cand: MidiTrackCandidate, event: MouseEvent): void {
    event.stopPropagation();
    if (this.previewSoloChannel() !== null) {
      this.previewSoloChannel.set(null);
    }
    this.selectedMutedChannels.update((cur) => {
      const next = new Set(cur);
      if (next.has(cand.channel)) next.delete(cand.channel);
      else next.add(cand.channel);
      return Array.from(next).sort((a, b) => a - b);
    });
    this.midiError.set('');
    this.midiPlayer.updateLayerPreviewMix(
      new Set(this.selectedMutedChannels()),
      this.previewSoloChannel(),
    );
  }

  unmuteAllLayers(): void {
    this.previewSoloChannel.set(null);
    this.selectedMutedChannels.set([]);
    this.midiPlayer.updateLayerPreviewMix(new Set(), null);
  }

  async toggleLayerSolo(cand: MidiTrackCandidate, event: MouseEvent): Promise<void> {
    event.stopPropagation();
    const nextSolo = this.previewSoloChannel() === cand.channel ? null : cand.channel;
    this.previewSoloChannel.set(nextSolo);
    const mutedSet = new Set(this.selectedMutedChannels());
    if (this.midiPlayer.layerPreviewActive()) {
      this.midiPlayer.updateLayerPreviewMix(mutedSet, nextSolo);
      return;
    }
    if (nextSolo !== null) {
      const midiUrl = this.manifest()?.midi_url;
      if (!midiUrl) return;
      if (this.audioPlayer.isPlaying()) {
        this.audioPlayer.pause();
      }
      const bus = this.audioPlayer.getAuxBus();
      await this.midiPlayer
        .startLayerPreview(midiUrl, mutedSet, nextSolo, bus.context, bus.input)
        .catch(() => undefined);
    }
  }

  stopMidiLayerPreview(): void {
    this.previewSoloChannel.set(null);
    this.midiPlayer.stopLayerPreview();
  }

  toggleMidiTrack(cand: MidiTrackCandidate): void {
    if (this.anyAnalyzing() || this.isPercussionLayer(cand)) return;
    const key = trackKey(cand.track, cand.channel);
    this.selectedMidiTrackKeys.update((cur) =>
      cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key],
    );
    this.midiError.set('');
  }

  async setMidiBackingOnly(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing()) return;

    this.midiError.set('');
    try {
      await this.tasks.selectMidiTracks(
        current,
        {
          update_melody: true,
          disable_melody: true,
          muted_channels: this.selectedMutedChannels(),
          apply_aligned_melody: true,
        },
        'Backing only (no melody channel)',
        true,
      );
      this.melodyGuideInfo.set(null);
      this.selectedMidiTrackKeys.set([]);
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not mark MIDI as backing only.'));
    }
  }

  async applyMidiTrackSelection(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.midiLayersDirty()) return;

    const melodyChanged = this.midiTrackSelectionDirty();
    const muted = this.selectedMutedChannels();

    if (!melodyChanged) {
      this.midiError.set('');
      try {
        await this.tasks.selectMidiTracks(
          current,
          {
            update_melody: false,
            muted_channels: muted,
          },
          muted.length
            ? `Muted ${muted.length} MIDI ${muted.length === 1 ? 'layer' : 'layers'} for playback`
            : 'All MIDI layers enabled for playback',
          false,
        );
      } catch (err) {
        this.midiError.set(this.extractError(err, 'Could not save MIDI layer mute settings.'));
      }
      return;
    }

    const chosenKeys = new Set(this.selectedMidiTrackKeys());
    if (!chosenKeys.size) {
      await this.setMidiBackingOnly();
      return;
    }

    const ordered = this.midiCandidates().filter(
      (cand) => !this.isPercussionLayer(cand) && chosenKeys.has(trackKey(cand.track, cand.channel)),
    );
    if (!ordered.length) return;

    const payload =
      ordered.length === 1
        ? {
            update_melody: true,
            track: ordered[0].track,
            channel: ordered[0].channel,
            muted_channels: muted,
            disable_melody: false,
            apply_aligned_melody: true,
          }
        : {
            update_melody: true,
            streams: ordered.map((c) => ({ track: c.track, channel: c.channel })),
            muted_channels: muted,
            disable_melody: false,
            apply_aligned_melody: true,
          };

    const chList = Array.from(new Set(ordered.map((c) => c.channel_display))).join(', ');
    this.midiError.set('');
    try {
      await this.tasks.selectMidiTracks(current, payload, `Melody: Ch ${chList}`, true);
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not update MIDI layers.'));
    }
  }

  async resetMidiTracksToAuto(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing()) return;

    this.midiError.set('');
    try {
      this.selectedMutedChannels.set([]);
      this.previewSoloChannel.set(null);
      await this.tasks.selectMidiTracks(
        current,
        {
          update_melody: true,
          track: null,
          channel: null,
          streams: null,
          channels: null,
          muted_channels: [],
          disable_melody: false,
          apply_aligned_melody: true,
        },
        'Auto-detected melody & unmuted all layers',
        true,
      );
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not auto-detect MIDI vocal layers.'));
    }
  }

  async saveMetadata(): Promise<void> {
    const current = this.manifest();
    if (!current || this.saving() || this.anyAnalyzing()) return;

    const d = this.draft();
    const title = d.title.trim();
    const artist = d.artist.trim();
    const album = d.album.trim();
    if (!title || !artist || !album) {
      this.error.set('Title, artist, and album are required.');
      return;
    }

    const payload: SongMetadataUpdate = {
      title,
      artist,
      album,
      album_artist: d.album_artist.trim() || null,
      year: parseOptionalInt(d.year),
      genre: d.genre.trim() || null,
      language: d.language.trim() || null,
      track_number: parseOptionalInt(d.track_number),
      disc_number: parseOptionalInt(d.disc_number),
      composer: d.composer.trim() || null,
      comment: d.comment.trim() || null,
      bpm: parseOptionalFloat(d.bpm),
      musical_key: d.musical_key.trim() || null,
      replaygain_track_gain: parseOptionalFloat(d.replaygain_track_gain),
      replaygain_track_peak: parseOptionalFloat(d.replaygain_track_peak),
      replaygain_album_gain: parseOptionalFloat(d.replaygain_album_gain),
      replaygain_album_peak: parseOptionalFloat(d.replaygain_album_peak),
    };

    this.savingSingle.set(true);
    this.error.set('');
    this.saveStatus.set('Saving…');

    try {
      const updated = await firstValueFrom(this.songsService.updateSongMetadata(current, payload));
      if (this.destroyed) return;
      this.loadedIdentity = `${updated.artist}\u0000${updated.album}\u0000${updated.title}`;
      this.applyManifest(updated, true);
      this.syncNowPlaying(current, updated);
      this.saved.emit(updated);
      this.saveStatus.set('Saved');
      const rawCov = songCover(updated);
      const thumb = rawCov ? sizedImageUrl(rawCov, 128) : null;
      this.toast.notify({
        slotKey: `song-edit:${songKey(updated)}`,
        category: 'queue',
        kind: 'success',
        compact: true,
        message: `Saved ${songTitle(updated)}`,
        covers: thumb ? [thumb] : undefined,
        durationMs: 2800,
      });
    } catch (err) {
      if (this.destroyed) return;
      this.saveStatus.set('');
      this.error.set(this.extractError(err, 'Could not save metadata.'));
    } finally {
      if (!this.destroyed) this.savingSingle.set(false);
    }
  }

  async saveAndClose(): Promise<void> {
    this.confirmClose.set(false);
    if (this.isBatchMode()) {
      await this.saveBatchMetadata();
    } else {
      await this.saveMetadata();
    }
    if (!this.error() && !this.dirty()) {
      this.close();
    }
  }

  async analyzeAllAudio(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.analysisAudioAvailable()) return;
    this.vocalRangeError.set('');
    this.musicalKeyError.set('');
    this.bpmError.set('');
    try {
      await this.tasks.analyzeAllAudio(current);
    } catch (err) {
      this.vocalRangeError.set(this.extractError(err, 'Audio analysis failed.'));
    }
  }

  async analyzeVocalRange(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.vocalStemAvailable()) return;
    this.vocalRangeError.set('');
    try {
      await this.tasks.analyzeVocalRange(current);
    } catch (err) {
      this.vocalRangeError.set(this.extractError(err, 'Vocal range analysis failed.'));
    }
  }

  async splitKaraokeStems(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.vocalStemAvailable()) return;
    this.karaokeSplitError.set('');
    try {
      await this.tasks.splitKaraokeStems(current);
    } catch (err) {
      this.karaokeSplitError.set(
        this.extractError(err, 'Could not queue lead & backing vocal split.'),
      );
    }
  }

  async swapVocalStems(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.karaokeStemsAvailable()) return;
    this.karaokeSplitError.set('');
    try {
      await this.tasks.swapVocalStems(current);
    } catch (err) {
      this.karaokeSplitError.set(
        this.extractError(err, 'Could not swap lead and backing vocal stems.'),
      );
    }
  }

  keepBackingUnmutedFromHint(): void {
    const current = this.manifest();
    if (!current) return;
    this.pitchGuide.keepBackingUnmutedForSong(current);
  }

  dismissStemSplitHint(): void {
    const current = this.manifest();
    if (!current) return;
    this.pitchGuide.dismissStemSplitHint(current);
  }

  async onMelodyFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    const current = this.manifest();
    if (!file || !current || this.anyAnalyzing()) return;

    this.stopMidiLayerPreview();
    this.midiError.set('');
    this.confirmDetachMidi.set(false);
    try {
      await this.tasks.uploadMelodyGuide(current, file);
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not import MIDI / KAR file.'));
    }
  }

  async detachMidiKaraoke(): Promise<void> {
    const current = this.manifest();
    if (!current || !this.isHybridMidi() || this.anyAnalyzing()) return;

    this.stopMidiLayerPreview();
    this.midiError.set('');
    try {
      await this.tasks.detachMidiKaraoke(current);
      this.confirmDetachMidi.set(false);
      this.midiTracksInfo.set(null);
      this.selectedMidiTrackKeys.set([]);
      this.selectedMutedChannels.set([]);
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not detach MIDI Karaoke file.'));
    }
  }

  async removeMelodyGuide(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.melodyGuideAvailable()) return;

    this.midiError.set('');
    try {
      await this.tasks.removeMelodyGuide(current);
      this.melodyGuideInfo.set(null);
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not remove melody guide.'));
    }
  }

  async analyzeMusicalKey(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.analysisAudioAvailable()) return;
    this.musicalKeyError.set('');
    try {
      await this.tasks.analyzeMusicalKey(current);
    } catch (err) {
      this.musicalKeyError.set(this.extractError(err, 'Key analysis failed.'));
    }
  }

  async analyzeBpm(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.analysisAudioAvailable()) return;
    this.bpmError.set('');
    try {
      await this.tasks.analyzeBpm(current);
    } catch (err) {
      this.bpmError.set(this.extractError(err, 'BPM analysis failed.'));
    }
  }

  onPanelChanged(updated: SongManifest | null): void {
    if (this.destroyed) return;
    const current = this.manifest();
    if (!current) return;
    if (updated) {
      this.applyManifest(updated, false);
      const alreadyCommitted = this.tasks.lastSongUpdate()?.updated === updated;
      if (!alreadyCommitted) {
        this.syncNowPlaying(current, updated);
        if (!this.destroyed) this.saved.emit(updated);
      }
      return;
    }
    void this.refreshManifestFromServer(current, false);
  }

  requestClose(): void {
    if (this.leaving()) return;
    if (this.isBatchMode() && this.saving()) {
      this.tasks.detachBatchProgressToToast();
      this.close();
      return;
    }
    if (this.dirty()) {
      this.confirmClose.set(true);
      return;
    }
    this.close();
  }

  close(): void {
    if (this.leaving() || this.destroyed) return;
    this.stopMidiLayerPreview();
    this.leaving.set(true);
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this.closeTimer = setTimeout(
      () => {
        this.closeTimer = null;
        if (!this.destroyed) this.closed.emit();
      },
      reducedMotion ? 0 : 180,
    );
  }

  private seedLookupInputs(song: SongManifest): void {
    const artist = songArtist(song);
    const album = songAlbum(song);
    const albLow = album.toLowerCase();
    this.lookupTitle.set(songTitle(song));
    this.lookupArtist.set(artist.toLowerCase() === 'unknown artist' ? '' : artist);
    this.lookupAlbum.set(albLow === 'unknown album' || albLow === 'midi karaoke' ? '' : album);
  }

  private async loadMelodyGuideInfo(song: SongManifest): Promise<void> {
    const seq = ++this.melodyInfoSeq;
    try {
      const info = await firstValueFrom(this.songsService.getSongMelodyGuide(song));
      if (seq === this.melodyInfoSeq) {
        this.melodyGuideInfo.set(info);
      }
    } catch {
      if (seq === this.melodyInfoSeq) {
        this.melodyGuideInfo.set(null);
      }
    }
  }

  private async loadMidiTracks(song: SongManifest): Promise<void> {
    const seq = ++this.midiTracksSeq;
    this.loadingMidiTracks.set(true);
    try {
      const info = await firstValueFrom(this.songsService.listSongMidiTracks(song));
      if (seq === this.midiTracksSeq) {
        this.midiTracksInfo.set(info);
        this.selectedMidiTrackKeys.set(extractSavedTrackKeys(info, this.manifest()));
        this.selectedMutedChannels.set(extractSavedMuted(info, this.manifest()));
      }
    } catch {
      if (seq === this.midiTracksSeq) {
        this.midiTracksInfo.set(null);
        this.selectedMidiTrackKeys.set([]);
        this.selectedMutedChannels.set([]);
      }
    } finally {
      if (seq === this.midiTracksSeq) {
        this.loadingMidiTracks.set(false);
      }
    }
  }

  private updateStickyState(el: HTMLElement): void {
    const canScroll = el.scrollHeight - el.clientHeight > 2;
    const topStuck = canScroll && el.scrollTop > 2;
    const bottomStuck = canScroll && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    if (this.headerStuck() !== topStuck) this.headerStuck.set(topStuck);
    if (this.footerStuck() !== bottomStuck) this.footerStuck.set(bottomStuck);
  }

  private async refreshManifestFromServer(
    target: SongManifest,
    resetDraft: boolean,
    reloadMelody = false,
    forceSyncFields: (keyof MetadataDraft)[] = [],
  ): Promise<void> {
    try {
      const fresh = await firstValueFrom(
        this.songsService.getManifest(target.artist, target.album, target.title),
      );
      if (this.destroyed) return;
      this.applyManifest(fresh, resetDraft, forceSyncFields);
      this.syncNowPlaying(target, fresh, reloadMelody);
      if (!resetDraft && !this.destroyed) {
        this.saved.emit(fresh);
      }
    } catch {
      // Keep existing manifest if background refresh fails.
    }
  }

  private applyManifest(
    song: SongManifest,
    resetDraft: boolean,
    forceSyncFields: (keyof MetadataDraft)[] = [],
  ): void {
    this.manifest.set(song);
    const freshDraft = draftFromManifest(song);

    if (resetDraft) {
      this.baseline.set(freshDraft);
      this.draft.set(freshDraft);
      return;
    }

    const prevBase = this.baseline();
    const curDraft = this.draft();
    const mergedDraft: MetadataDraft = { ...curDraft };
    for (const key of Object.keys(freshDraft) as (keyof MetadataDraft)[]) {
      if (forceSyncFields.includes(key) || curDraft[key] === prevBase[key]) {
        (mergedDraft as unknown as Record<string, unknown>)[key] = freshDraft[key];
      }
    }
    this.baseline.set(freshDraft);
    this.draft.set(mergedDraft);
  }

  private syncNowPlaying(
    previous: SongManifest,
    updated: SongManifest,
    reloadMelody = false,
  ): void {
    const active = this.songsService.currentSong();
    if (
      active &&
      active.artist === previous.artist &&
      active.album === previous.album &&
      active.title === previous.title
    ) {
      this.songsService.setNowPlaying(updated, this.songsService.currentQueueTaskId());
      if (reloadMelody) {
        this.melodySynth.clear();
        void this.melodySynth.loadForSong(updated, this.audioPlayer.playbackMode());
      }
    }
  }

  private measureIndicator(): void {
    const idx = this.tabs.findIndex((t) => t.id === this.activeTab());
    const btn = this.tabButtons()[idx]?.nativeElement;
    if (!btn) return;
    const x = btn.offsetLeft;
    const width = btn.offsetWidth;
    const prev = this.indicator();
    if (!prev.ready || prev.x !== x || prev.width !== width) {
      this.indicator.set({ x, width, ready: true });
    }

    if (!this.hasPositionedIndicator) {
      this.hasPositionedIndicator = true;
      if (typeof requestAnimationFrame !== 'undefined') {
        requestAnimationFrame(() => this.indicatorAnimated.set(true));
      } else {
        this.indicatorAnimated.set(true);
      }
    }
  }

  private extractError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      return err.error?.detail || err.message || fallback;
    }
    return err instanceof Error ? err.message : fallback;
  }
}