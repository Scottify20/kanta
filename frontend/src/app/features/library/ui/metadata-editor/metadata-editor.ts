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
  LucideBan,
  LucideCheck,
  LucideChevronDown,
  LucideDownload,
  LucideFileText,
  LucideImage,
  LucideInfo,
  LucideLayers,
  LucideMic,
  LucideMusic,
  LucideRefreshCw,
  LucideRotateCcw,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideTag,
  LucideTrash2,
  LucideUpload,
  LucideX,
} from '@lucide/angular';
import { firstValueFrom } from 'rxjs';

import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { ModalShell } from '../../../../shared/components/modal-shell/modal-shell';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import { LayoutService } from '../../../../shared/services/layout.service';
import { songCover } from '../../../../shared/services/library.service';
import { MelodyGuideSynthService } from '../../../../shared/services/melody-guide-synth.service';
import {
  MelodyGuide,
  MidiMelodyLayer,
  MidiTrackCandidate,
  SongManifest,
  SongMetadataUpdate,
  SongsService,
  hasKaraokeStems,
  hasVocalRange,
  hasVocalStem,
  resolveMidiBandKeyCompensation,
  resolveSongMidiMelodyChannels,
  songAlbum,
  songArtist,
  songTitle,
} from '../../../../shared/services/songs.service';
import { ToastService } from '../../../../shared/services/toast.service';
import { sizedImageUrl } from '../../../../shared/util/image-url';
import { CoverDropZone } from './cover-drop-zone';
import { LyricsFilesPanel } from './lyrics-files-panel';
import { ProcessingInfoPanel } from './processing-info-panel';
import { ReplaygainPanel } from './replaygain-panel';

export type EditorTabId = 'details' | 'cover' | 'lyrics' | 'audio' | 'info';

export interface MetadataDraft {
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  year: string;
  genre: string;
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

interface EditorTabDef {
  id: EditorTabId;
  label: string;
  accent: string;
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
  candidates: MidiTrackCandidate[];
}

const EDITOR_TABS: readonly EditorTabDef[] = [
  { id: 'details', label: 'Details', accent: '#79cfe0' },
  { id: 'cover', label: 'Cover', accent: '#e5a0c1' },
  { id: 'lyrics', label: 'Lyrics', accent: '#b9ace6' },
  { id: 'audio', label: 'Audio', accent: '#e5c46a' },
  { id: 'info', label: 'Info', accent: '#79cfa9' },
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
      if (cSet.has(cand.channel)) keys.add(trackKey(cand.track, cand.channel));
    }
    if (keys.size) return Array.from(keys);
  }
  const trk = info?.selected_track ?? manifest?.midi_melody_track;
  const ch = info?.selected_channel ?? manifest?.midi_melody_channel;
  if (typeof trk === 'number' && typeof ch === 'number') {
    keys.add(trackKey(trk, ch));
  }
  return Array.from(keys);
}

@Component({
  selector: 'app-metadata-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    InfoTip,
    ModalShell,
    Tooltip,
    CoverDropZone,
    LyricsFilesPanel,
    ReplaygainPanel,
    ProcessingInfoPanel,
    LucideBan,
    LucideCheck,
    LucideChevronDown,
    LucideDownload,
    LucideFileText,
    LucideImage,
    LucideInfo,
    LucideLayers,
    LucideMic,
    LucideMusic,
    LucideRefreshCw,
    LucideRotateCcw,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideTag,
    LucideTrash2,
    LucideUpload,
    LucideX,
  ],
  templateUrl: './metadata-editor.html',
  styleUrl: './metadata-editor.scss',
})
export class MetadataEditor {
  readonly song = input.required<SongManifest>();
  readonly closed = output<void>();
  readonly saved = output<SongManifest>();

  private readonly songsService = inject(SongsService);
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly melodySynth = inject(MelodyGuideSynthService);
  private readonly layout = inject(LayoutService);
  private readonly toast = inject(ToastService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  private readonly tabBarEl = viewChild<ElementRef<HTMLElement>>('tabBarEl');
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('tabBtn');
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');

  readonly tabs = EDITOR_TABS;
  readonly musicalKeyOptions = MUSICAL_KEY_OPTIONS;

  readonly activeTab = signal<EditorTabId>('details');
  readonly activeTabMeta = computed(
    () => this.tabs.find((t) => t.id === this.activeTab()) ?? this.tabs[0],
  );

  readonly indicator = signal<IndicatorRect>({ x: 0, width: 0, ready: false });
  readonly indicatorAnimated = signal(false);
  readonly indicatorTransform = computed(() => `translate3d(${this.indicator().x}px, 0, 0)`);
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);

  readonly manifest = signal<SongManifest | null>(null);
  readonly melodyGuideInfo = signal<MelodyGuide | null>(null);
  readonly midiTracksInfo = signal<MidiTracksResponse | null>(null);
  readonly selectedMidiTrackKeys = signal<string[]>([]);
  readonly loadingMidiTracks = signal(false);
  readonly selectingMidiTrack = signal(false);
  readonly detachingMidi = signal(false);
  readonly confirmDetachMidi = signal(false);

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
  readonly saving = signal(false);
  readonly analyzingVocalRange = signal(false);
  readonly splittingKaraokeStems = signal(false);
  readonly analyzingMusicalKey = signal(false);
  readonly analyzingBpm = signal(false);
  readonly uploadingMelody = signal(false);
  readonly deletingMelody = signal(false);
  readonly saveStatus = signal('');
  readonly error = signal('');
  readonly vocalRangeError = signal('');
  readonly karaokeSplitError = signal('');
  readonly midiError = signal('');
  readonly musicalKeyError = signal('');
  readonly bpmError = signal('');

  readonly headerThumbUrl = computed(() => {
    const m = this.manifest();
    const raw = m ? songCover(m) : null;
    return raw ? sizedImageUrl(raw, 128) : null;
  });

  readonly headerTitle = computed(() => {
    const m = this.manifest();
    return m ? songTitle(m) : '';
  });

  readonly headerSubtitle = computed(() => {
    const m = this.manifest();
    if (!m) return '';
    return `${songArtist(m)} · ${songAlbum(m)}`;
  });

  readonly isMidiOnly = computed(() => this.manifest()?.is_midi_only === true);
  readonly hasMidiKaraoke = computed(() => this.manifest()?.has_midi_karaoke === true);
  readonly isHybridMidi = computed(() => this.hasMidiKaraoke() && !this.isMidiOnly());

  readonly midiMelodyDisabled = computed(
    () =>
      this.midiTracksInfo()?.melody_disabled === true ||
      this.manifest()?.midi_melody_disabled === true ||
      (this.hasMidiKaraoke() &&
        resolveSongMidiMelodyChannels(this.manifest()).length === 0 &&
        this.savedMidiTrackKeys().length === 0),
  );

  readonly dirty = computed(() => !draftsEqual(this.draft(), this.baseline()));

  readonly anyAnalyzing = computed(
    () =>
      this.analyzingVocalRange() ||
      this.splittingKaraokeStems() ||
      this.analyzingMusicalKey() ||
      this.analyzingBpm() ||
      this.uploadingMelody() ||
      this.deletingMelody() ||
      this.selectingMidiTrack() ||
      this.detachingMidi(),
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

  readonly midiTrackSelectionDirty = computed(() => {
    const a = [...this.selectedMidiTrackKeys()].sort();
    const b = [...this.savedMidiTrackKeys()].sort();
    return a.length !== b.length || a.some((val, idx) => val !== b[idx]);
  });

  readonly midiLayerRoleByKey = computed(() => {
    const map = new Map<string, string>();
    const layers = this.midiTracksInfo()?.selected_layers ?? this.manifest()?.midi_melody_layers ?? [];
    for (const layer of layers) {
      map.set(trackKey(layer.track, layer.channel), LAYER_ROLE_LABELS[layer.role] ?? 'Layer');
    }
    return map;
  });

  readonly lyricsLevelLabel = computed(() => {
    const level = this.manifest()?.lyrics_level;
    if (level === 'word') return 'Word-synced';
    if (level === 'line') return 'Line-synced';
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

  private loadedIdentity = '';
  private melodyInfoSeq = 0;
  private midiTracksSeq = 0;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private hasPositionedIndicator = false;

  constructor() {
    if (!this.layout.queuePinned()) {
      this.layout.setQueueHovered(false);
    }

    this.destroyRef.onDestroy(() => {
      if (this.closeTimer) clearTimeout(this.closeTimer);
    });

    effect(() => {
      const incoming = this.song();
      const identity = `${incoming.artist}\u0000${incoming.album}\u0000${incoming.title}`;
      if (identity === this.loadedIdentity && untracked(() => this.manifest())) {
        return;
      }
      this.loadedIdentity = identity;
      this.melodyGuideInfo.set(null);
      this.midiTracksInfo.set(null);
      this.selectedMidiTrackKeys.set([]);
      this.confirmDetachMidi.set(false);
      this.midiError.set('');
      this.applyManifest(incoming, true);
      void this.refreshManifestFromServer(incoming, true);
    });

    effect(() => {
      const tab = this.activeTab();
      const m = this.manifest();
      if (tab !== 'audio' || !m) return;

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
        }
      });
    });

    effect((onCleanup) => {
      this.activeTab();
      const buttons = this.tabButtons();
      const bar = this.tabBarEl()?.nativeElement;
      if (!bar || !buttons.length) return;

      this.measureIndicator();

      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(() => this.measureIndicator());
        observer.observe(bar);
        for (const btn of buttons) observer.observe(btn.nativeElement);
        onCleanup(() => observer.disconnect());
      }
    });

    effect((onCleanup) => {
      this.activeTab();
      this.manifest();
      const el = this.scrollHost()?.nativeElement;
      if (!el) {
        this.headerStuck.set(false);
        this.footerStuck.set(false);
        return;
      }

      const sync = (): void => this.updateStickyState(el);
      const observer =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => this.ngZone.run(sync))
          : null;

      this.ngZone.runOutsideAngular(() => {
        observer?.observe(el);
        for (const child of Array.from(el.children)) {
          observer?.observe(child);
        }
      });

      const frame = requestAnimationFrame(sync);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        observer?.disconnect();
      });
    });
  }

  onContentScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (this.dirty() && !this.saving() && !this.anyAnalyzing()) {
        void this.saveMetadata();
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

  midiTrackKey(cand: MidiTrackCandidate): string {
    return trackKey(cand.track, cand.channel);
  }

  isMidiTrackSelected(cand: MidiTrackCandidate): boolean {
    return this.selectedMidiTrackKeys().includes(trackKey(cand.track, cand.channel));
  }

  midiTrackRoleLabel(cand: MidiTrackCandidate): string | null {
    return this.midiLayerRoleByKey().get(trackKey(cand.track, cand.channel)) ?? null;
  }

  midiTrackMetaSummary(cand: MidiTrackCandidate): string {
    const parts = [`${cand.note_count} notes`, `${Math.round(cand.mono * 100)}% mono`];
    if (cand.lyric_sync > 0) {
      parts.push(`${Math.round(cand.lyric_sync * 100)}% lyric sync`);
    }
    return parts.join(' · ');
  }

  toggleMidiTrack(cand: MidiTrackCandidate): void {
    if (this.anyAnalyzing()) return;
    const key = trackKey(cand.track, cand.channel);
    this.selectedMidiTrackKeys.update((cur) =>
      cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key],
    );
    this.midiError.set('');
  }

  async setMidiBackingOnly(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing()) return;

    this.selectingMidiTrack.set(true);
    this.midiError.set('');
    try {
      await firstValueFrom(
        this.songsService.selectSongMidiTrack(current, {
          disable_melody: true,
          apply_aligned_melody: true,
        }),
      );
      this.melodyGuideInfo.set(null);
      this.selectedMidiTrackKeys.set([]);
      await this.refreshManifestFromServer(current, false, true);
      const latest = this.manifest();
      if (latest) {
        void this.loadMidiTracks(latest);
      }
      this.toast.success('MIDI set to backing only (no melody channel).');
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not mark MIDI as backing only.'));
    } finally {
      this.selectingMidiTrack.set(false);
    }
  }

  async applyMidiTrackSelection(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing()) return;

    const chosenKeys = new Set(this.selectedMidiTrackKeys());
    if (!chosenKeys.size) {
      await this.setMidiBackingOnly();
      return;
    }

    const ordered = this.midiCandidates().filter((cand) =>
      chosenKeys.has(trackKey(cand.track, cand.channel)),
    );
    if (!ordered.length) return;

    const payload =
      ordered.length === 1
        ? {
            track: ordered[0].track,
            channel: ordered[0].channel,
            disable_melody: false,
            apply_aligned_melody: true,
          }
        : {
            streams: ordered.map((c) => ({ track: c.track, channel: c.channel })),
            disable_melody: false,
            apply_aligned_melody: true,
          };

    this.selectingMidiTrack.set(true);
    this.midiError.set('');
    try {
      await firstValueFrom(this.songsService.selectSongMidiTrack(current, payload));
      await this.refreshManifestFromServer(current, false, true);
      const latest = this.manifest();
      if (latest) {
        void this.loadMelodyGuideInfo(latest);
        void this.loadMidiTracks(latest);
      }
      const chList = Array.from(new Set(ordered.map((c) => c.channel_display))).join(', ');
      this.toast.success(
        ordered.length === 1
          ? `Vocal melody set to Ch ${chList}.`
          : `Vocal melody layers set to Ch ${chList}.`,
      );
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not update MIDI vocal melody layers.'));
    } finally {
      this.selectingMidiTrack.set(false);
    }
  }

  async resetMidiTracksToAuto(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing()) return;

    this.selectingMidiTrack.set(true);
    this.midiError.set('');
    try {
      await firstValueFrom(
        this.songsService.selectSongMidiTrack(current, {
          track: null,
          channel: null,
          streams: null,
          channels: null,
          disable_melody: false,
          apply_aligned_melody: true,
        }),
      );
      await this.refreshManifestFromServer(current, false, true);
      const latest = this.manifest();
      if (latest) {
        void this.loadMelodyGuideInfo(latest);
        void this.loadMidiTracks(latest);
      }
      this.toast.success('Auto-detected vocal melody layers restored.');
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not auto-detect MIDI vocal layers.'));
    } finally {
      this.selectingMidiTrack.set(false);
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

    this.saving.set(true);
    this.error.set('');
    this.saveStatus.set('Saving…');

    try {
      const updated = await firstValueFrom(this.songsService.updateSongMetadata(current, payload));
      this.loadedIdentity = `${updated.artist}\u0000${updated.album}\u0000${updated.title}`;
      this.applyManifest(updated, true);
      this.syncNowPlaying(current, updated);
      this.saved.emit(updated);
      this.saveStatus.set('Saved');
      this.toast.success('Metadata saved.');
    } catch (err) {
      this.saveStatus.set('');
      this.error.set(this.extractError(err, 'Could not save metadata.'));
    } finally {
      this.saving.set(false);
    }
  }

  async analyzeVocalRange(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.vocalStemAvailable()) return;
    this.analyzingVocalRange.set(true);
    this.vocalRangeError.set('');
    try {
      const updated = await this.songsService.analyzeSongVocalRange(current, true);
      if (updated) {
        this.applyManifest(updated, false);
        this.syncNowPlaying(current, updated);
        this.saved.emit(updated);
        this.toast.success('Vocal range & FX analyzed.');
      }
    } catch (err) {
      this.vocalRangeError.set(this.extractError(err, 'Vocal range analysis failed.'));
    } finally {
      this.analyzingVocalRange.set(false);
    }
  }

  async splitKaraokeStems(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.vocalStemAvailable()) return;
    this.splittingKaraokeStems.set(true);
    this.karaokeSplitError.set('');
    try {
      const updated = await this.songsService.analyzeSongAudio(current, {
        vocal_range: true,
        musical_key: false,
        bpm: false,
        replaygain: false,
        save_karaoke_stems: true,
      });
      this.applyManifest(updated, false);
      this.syncNowPlaying(current, updated);
      this.saved.emit(updated);
      this.toast.success('Lead & backing stems split.');
    } catch (err) {
      this.karaokeSplitError.set(
        this.extractError(err, 'Could not split lead & backing vocals.'),
      );
    } finally {
      this.splittingKaraokeStems.set(false);
    }
  }

  async onMelodyFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    const current = this.manifest();
    if (!file || !current || this.anyAnalyzing()) return;

    this.uploadingMelody.set(true);
    this.midiError.set('');
    this.confirmDetachMidi.set(false);
    try {
      const res = await firstValueFrom(this.songsService.uploadSongMelodyGuide(current, file));
      await this.refreshManifestFromServer(current, false, true);
      const latest = this.manifest();
      if (latest) {
        if (latest.has_melody_guide) void this.loadMelodyGuideInfo(latest);
        if (latest.has_midi_karaoke) void this.loadMidiTracks(latest);
      }

      if (res.note_count > 0 && res.alignment && res.alignment.method !== 'none') {
        const pct = Math.round((res.alignment.confidence ?? 0) * 100);
        const shift = resolveMidiBandKeyCompensation(res.alignment);
        const shiftLabel = shift === 0 ? '0 st' : `${shift > 0 ? '+' : ''}${shift} st`;
        const layerCount = res.melody_channels?.length ?? 1;
        const layerNote = layerCount > 1 ? ` · ${layerCount} layers` : '';
        this.toast.success(
          `Attached MIDI/KAR (${res.note_count} notes${layerNote} · ${pct}% aligned · ${shiftLabel}).`,
        );
      } else if (res.note_count > 0) {
        this.toast.success(`Imported MIDI/KAR (${res.note_count} notes).`);
      } else {
        this.toast.show(
          'Attached MIDI/KAR for playback (no monophonic melody track detected).',
          'info',
        );
      }
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not import MIDI / KAR file.'));
    } finally {
      this.uploadingMelody.set(false);
    }
  }

  async detachMidiKaraoke(): Promise<void> {
    const current = this.manifest();
    if (!current || !this.isHybridMidi() || this.anyAnalyzing()) return;

    this.detachingMidi.set(true);
    this.midiError.set('');
    try {
      await firstValueFrom(this.songsService.deleteSongMidiKaraoke(current));
      this.confirmDetachMidi.set(false);
      this.midiTracksInfo.set(null);
      this.selectedMidiTrackKeys.set([]);
      await this.refreshManifestFromServer(current, false, true);
      this.toast.show('Detached MIDI Karaoke from this song.', 'info');
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not detach MIDI Karaoke file.'));
    } finally {
      this.detachingMidi.set(false);
    }
  }

  async removeMelodyGuide(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.melodyGuideAvailable()) return;

    this.deletingMelody.set(true);
    this.midiError.set('');
    try {
      await firstValueFrom(this.songsService.deleteSongMelodyGuide(current));
      this.melodyGuideInfo.set(null);
      await this.refreshManifestFromServer(current, false, true);
      this.toast.show('Melody guide removed.', 'info');
    } catch (err) {
      this.midiError.set(this.extractError(err, 'Could not remove melody guide.'));
    } finally {
      this.deletingMelody.set(false);
    }
  }

  async analyzeMusicalKey(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.analysisAudioAvailable()) return;
    this.analyzingMusicalKey.set(true);
    this.musicalKeyError.set('');
    try {
      const updated = await this.songsService.analyzeSongMusicalKey(current);
      this.applyManifest(updated, false, ['musical_key']);
      this.syncNowPlaying(current, updated);
      this.saved.emit(updated);
      this.toast.success(`Musical key detected: ${updated.musical_key || 'Unknown'}`);
    } catch (err) {
      this.musicalKeyError.set(this.extractError(err, 'Key analysis failed.'));
    } finally {
      this.analyzingMusicalKey.set(false);
    }
  }

  async analyzeBpm(): Promise<void> {
    const current = this.manifest();
    if (!current || this.anyAnalyzing() || !this.analysisAudioAvailable()) return;
    this.analyzingBpm.set(true);
    this.bpmError.set('');
    try {
      const updated = await this.songsService.analyzeSongAudio(current, {
        vocal_range: false,
        musical_key: false,
        bpm: true,
        replaygain: false,
      });
      this.applyManifest(updated, false, ['bpm']);
      this.syncNowPlaying(current, updated);
      this.saved.emit(updated);
      this.toast.success(updated.bpm ? `BPM detected: ${Math.round(updated.bpm)}` : 'BPM analyzed.');
    } catch (err) {
      this.bpmError.set(this.extractError(err, 'BPM analysis failed.'));
    } finally {
      this.analyzingBpm.set(false);
    }
  }

  onPanelChanged(): void {
    const current = this.manifest();
    if (!current) return;
    void this.refreshManifestFromServer(current, false);
  }

  requestClose(): void {
    if (this.leaving()) return;
    if (this.dirty()) {
      this.confirmClose.set(true);
      return;
    }
    this.close();
  }

  close(): void {
    if (this.leaving()) return;
    this.leaving.set(true);
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this.closeTimer = setTimeout(
      () => {
        this.closeTimer = null;
        this.closed.emit();
      },
      reducedMotion ? 0 : 180,
    );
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
      }
    } catch {
      if (seq === this.midiTracksSeq) {
        this.midiTracksInfo.set(null);
        this.selectedMidiTrackKeys.set([]);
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
  ): Promise<void> {
    try {
      const fresh = await firstValueFrom(
        this.songsService.getManifest(target.artist, target.album, target.title),
      );
      this.applyManifest(fresh, resetDraft);
      this.syncNowPlaying(target, fresh, reloadMelody);
      if (!resetDraft) {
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
    this.indicator.set({ x: btn.offsetLeft, width: btn.offsetWidth, ready: true });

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