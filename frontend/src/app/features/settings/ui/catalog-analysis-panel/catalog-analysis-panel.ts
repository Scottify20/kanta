import { TitleCasePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucideChevronDown,
  LucideDisc3,
  LucideFileAudio,
  LucideFilePlus,
  LucideFolderOpen,
  LucideHardDrive,
  LucideImage,
  LucideLayers,
  LucideMic,
  LucideMusic,
  LucideRefreshCw,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideTag,
  LucideTrash2,
  LucideUsers,
} from '@lucide/angular';
import { InfoTip } from '../../../../shared/ui/info-tip/info-tip';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import {
  BatchSongAnalysisOptions,
  BatchSourceScope,
  MetadataProposal,
  MidiArchiveProposal,
} from '../../../../core/api/songs.service';
import {
  BatchToolTab,
  CatalogToolsService,
  proposalKey,
} from '../../../../core/catalog/catalog-tools.service';
import { LayoutService } from '../../../../core/shell/layout.service';

interface AnalysisFieldChoice {
  key: 'vocal_range' | 'musical_key' | 'bpm' | 'replaygain';
  label: string;
  tip: string;
}

interface MetadataFieldChoice {
  id: string;
  label: string;
}

interface ReadinessMetric {
  id: string;
  label: string;
  done: number;
  total: number;
  pct: number;
  missing: number;
  accent?: 'midi' | 'default';
  actionTab: BatchToolTab;
  analysisKey?: 'vocal_range' | 'musical_key' | 'bpm' | 'replaygain';
  tip: string;
}

const BATCH_TAB_ORDER: readonly BatchToolTab[] = ['analysis', 'lyrics', 'metadata', 'midi_archive'];

const ANALYSIS_FIELD_CHOICES: readonly AnalysisFieldChoice[] = [
  {
    key: 'vocal_range',
    label: 'Vocal range & FX',
    tip: 'Extracts vocal range, duet part ranges, lyrics auto-sync, and v3 vocal FX curves from the vocal stem.',
  },
  {
    key: 'musical_key',
    label: 'Musical key',
    tip: 'Harmonic-filtered musical key and Camelot estimate from studio instrumental or master audio.',
  },
  {
    key: 'bpm',
    label: 'BPM / Tempo',
    tip: 'Estimates song tempo from percussive onset strength with octave correction on studio tracks and aligns delay FX detection.',
  },
  {
    key: 'replaygain',
    label: 'ReplayGain',
    tip: 'Measures integrated LUFS loudness and writes ReplayGain tags across studio stems.',
  },
];

const METADATA_FIELD_CHOICES: readonly MetadataFieldChoice[] = [
  { id: 'cover', label: 'Cover' },
  { id: 'genre', label: 'Genre' },
  { id: 'year', label: 'Year' },
  { id: 'album', label: 'Album' },
  { id: 'artist', label: 'Artist' },
  { id: 'title', label: 'Title' },
  { id: 'track_number', label: 'Track #' },
  { id: 'disc_number', label: 'Disc #' },
];

const STANDALONE_LIMIT_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 100, label: '100' },
  { value: 500, label: '500' },
  { value: 2000, label: '2,000' },
  { value: 0, label: 'All' },
];

@Component({
  selector: 'app-catalog-analysis-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    TitleCasePipe,
    InfoTip,
    Tooltip,
    LucideCheck,
    LucideChevronDown,
    LucideDisc3,
    LucideFileAudio,
    LucideFilePlus,
    LucideFolderOpen,
    LucideHardDrive,
    LucideImage,
    LucideLayers,
    LucideMic,
    LucideMusic,
    LucideRefreshCw,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideTag,
    LucideTrash2,
    LucideUsers,
  ],
  templateUrl: './catalog-analysis-panel.html',
  styleUrl: './catalog-analysis-panel.scss',
})
export class CatalogAnalysisPanel implements OnInit {
  readonly tools = inject(CatalogToolsService);
  readonly layout = inject(LayoutService);
  readonly browseMidiArchive = output<void>();
  readonly browseMidiArchiveFile = output<void>();

  readonly activeTab = this.tools.activeTab;
  readonly analysisOptions = this.tools.analysisOptions;
  readonly analysisSourceScope = computed<BatchSourceScope>(
    () => this.tools.analysisOptions().source_scope ?? 'studio',
  );
  readonly lyricsScope = this.tools.lyricsScope;
  readonly lyricsIncludeLocked = this.tools.lyricsIncludeLocked;
  readonly lyricsSourceScope = this.tools.lyricsSourceScope;
  readonly metadataFields = this.tools.metadataFields;
  readonly metadataConflictPolicy = this.tools.metadataConflictPolicy;
  readonly metadataDryRun = this.tools.metadataDryRun;
  readonly metadataSourceScope = this.tools.metadataSourceScope;

  readonly midiArchivePath = this.tools.midiArchivePath;
  readonly midiArchiveMode = this.tools.midiArchiveMode;
  readonly midiOverwriteExisting = this.tools.midiOverwriteExisting;
  readonly midiIncludePossible = this.tools.midiIncludePossible;
  readonly midiVerifyTitleOnly = this.tools.midiVerifyTitleOnly;
  readonly midiMaxStandalone = this.tools.midiMaxStandalone;
  readonly midiArchiveDryRun = this.tools.midiArchiveDryRun;

  readonly midiAdvancedOpen = signal(false);

  readonly analysisChoices = ANALYSIS_FIELD_CHOICES;
  readonly metadataFieldChoices = METADATA_FIELD_CHOICES;
  readonly standaloneLimitOptions = STANDALONE_LIMIT_OPTIONS;

  readonly activeTabIndex = computed(() => {
    const idx = BATCH_TAB_ORDER.indexOf(this.activeTab());
    return idx >= 0 ? idx : 0;
  });

  readonly standaloneMidiCount = computed(
    () => this.tools.stats()?.analysis.standalone_midi ?? 0,
  );

  readonly hybridMidiCount = computed(() => {
    const a = this.tools.stats()?.analysis;
    if (!a) return 0;
    return Math.max(0, (a.midi_karaoke ?? 0) - (a.standalone_midi ?? 0));
  });

  readonly studioSongCount = computed(() => {
    const stats = this.tools.stats();
    if (!stats) return 0;
    return Math.max(0, stats.total_songs - this.standaloneMidiCount());
  });

  readonly hasHybridLibrary = computed(
    () => this.studioSongCount() > 0 && this.standaloneMidiCount() > 0,
  );

  readonly songBreakdownSub = computed(() => {
    const stats = this.tools.stats();
    if (!stats || stats.total_songs === 0) return 'No tracks indexed';
    const parts: string[] = [];
    const studio = this.studioSongCount();
    const standalone = this.standaloneMidiCount();
    if (studio > 0 && standalone > 0) {
      parts.push(`${studio.toLocaleString()} studio`, `${standalone.toLocaleString()} MIDI`);
    } else if (standalone > 0) {
      parts.push(`${standalone.toLocaleString()} MIDI`);
    }
    if (stats.duet_songs > 0) {
      parts.push(`${stats.duet_songs.toLocaleString()} ${stats.duet_songs === 1 ? 'duet' : 'duets'}`);
    }
    return parts.length ? parts.join(' · ') : 'Studio audio';
  });

  readonly healthSummary = computed<{ text: string; hasIssue: boolean }>(() => {
    const stats = this.tools.stats();
    if (!stats || stats.total_songs === 0) return { text: 'Empty catalog', hasIssue: false };
    const issues: string[] = [];
    if (stats.health.missing_covers > 0) {
      issues.push(`${stats.health.missing_covers.toLocaleString()} no cover`);
    }
    if (stats.health.missing_stems > 0) {
      issues.push(`${stats.health.missing_stems.toLocaleString()} incomplete`);
    }
    if (!issues.length) return { text: 'All covers & stems healthy', hasIssue: false };
    return { text: issues.join(' · '), hasIssue: true };
  });

  readonly lyricsCoverage = computed(() => {
    const stats = this.tools.stats();
    if (!stats || !stats.total_songs) {
      return { wordPct: 0, linePct: 0, nonePct: 0, syncedPct: 0 };
    }
    const total = stats.total_songs;
    const wordPct = (stats.lyrics.word / total) * 100;
    const linePct = (stats.lyrics.line / total) * 100;
    const nonePct = Math.max(0, 100 - wordPct - linePct);
    return {
      wordPct: Math.round(wordPct * 10) / 10,
      linePct: Math.round(linePct * 10) / 10,
      nonePct: Math.round(nonePct * 10) / 10,
      syncedPct: Math.round(((stats.lyrics.word + stats.lyrics.line) / total) * 100),
    };
  });

  readonly readinessMetrics = computed<readonly ReadinessMetric[]>(() => {
    const stats = this.tools.stats();
    if (!stats || stats.total_songs === 0) return [];
    const total = stats.total_songs;
    const a = stats.analysis;

    const make = (
      id: string,
      label: string,
      doneRaw: number,
      denom: number,
      actionTab: BatchToolTab,
      tip: string,
      opts?: {
        analysisKey?: 'vocal_range' | 'musical_key' | 'bpm' | 'replaygain';
        accent?: 'midi' | 'default';
      },
    ): ReadinessMetric => {
      const done = Math.min(denom, Math.max(0, doneRaw));
      const pct = denom > 0 ? Math.round((done / denom) * 100) : 0;
      return {
        id,
        label,
        done,
        total: denom,
        pct,
        missing: Math.max(0, denom - done),
        actionTab,
        analysisKey: opts?.analysisKey,
        accent: opts?.accent ?? 'default',
        tip,
      };
    };

    const studioTotal = this.studioSongCount();
    const audioDenom = studioTotal > 0 ? studioTotal : total;
    const studioCoversDone =
      studioTotal > 0 && stats.health.studio_missing_covers !== undefined
        ? studioTotal - stats.health.studio_missing_covers
        : total - stats.health.missing_covers;
    const coversDenom =
      studioTotal > 0 && stats.health.studio_missing_covers !== undefined ? studioTotal : total;
    const vocalRangeDone =
      studioTotal > 0 && a.studio_vocal_profile !== undefined
        ? a.studio_vocal_profile
        : a.vocal_range;
    const keyDone = a.studio_musical_key !== undefined && studioTotal > 0 ? a.studio_musical_key : a.musical_key;
    const bpmDone = a.studio_bpm !== undefined && studioTotal > 0 ? a.studio_bpm : a.bpm;

    const items: ReadinessMetric[] = [
      make(
        'covers',
        studioTotal > 0 && stats.health.studio_missing_covers !== undefined
          ? 'Studio covers'
          : 'Album covers',
        studioCoversDone,
        coversDenom,
        'metadata',
        studioTotal > 0
          ? 'Studio tracks with embedded or cached album artwork'
          : 'Songs with embedded or cached album artwork',
      ),
      make(
        'vocal_range',
        'Vocal range & FX',
        vocalRangeDone,
        audioDenom,
        'analysis',
        'Studio tracks analyzed with v3 vocal range & FX curves',
        { analysisKey: 'vocal_range' },
      ),
      make(
        'musical_key',
        'Musical key',
        keyDone,
        audioDenom,
        'analysis',
        'Studio tracks with detected musical key & Camelot code',
        { analysisKey: 'musical_key' },
      ),
      make(
        'bpm',
        'BPM / Tempo',
        bpmDone,
        audioDenom,
        'analysis',
        'Studio tracks with detected BPM for tempo-synced delay & display',
        { analysisKey: 'bpm' },
      ),
      make(
        'replaygain',
        'ReplayGain',
        a.replaygain,
        audioDenom,
        'analysis',
        'Studio tracks measured for consistent -18 LUFS loudness',
        { analysisKey: 'replaygain' },
      ),
      make(
        'midi',
        'MIDI / Melody',
        a.midi_karaoke ?? a.melody_guide ?? 0,
        total,
        'midi_archive',
        'Songs with attached Karaoke MIDI or symbolic melody guide',
        { accent: 'midi' },
      ),
    ];

    if (studioTotal > 0 && a.studio_karaoke_3stem !== undefined) {
      items.push(
        make(
          'karaoke_3stem',
          '3-Stem vocals',
          a.studio_karaoke_3stem,
          studioTotal,
          'analysis',
          'Studio tracks separated into dedicated Lead & Backing vocal stems',
        ),
      );
    }

    return items;
  });

  readonly backgroundRunningBanner = computed<{ tab: BatchToolTab; label: string; progress: number } | null>(() => {
    const active = this.activeTab();
    if (active !== 'analysis' && this.tools.analysisRunning()) {
      return { tab: 'analysis', label: 'Audio analysis running', progress: this.tools.analysisTask()?.progress ?? 0 };
    }
    if (active !== 'lyrics' && this.tools.lyricsRunning()) {
      return { tab: 'lyrics', label: 'Lyrics fetch running', progress: this.tools.lyricsTask()?.progress ?? 0 };
    }
    if (active !== 'metadata' && this.tools.metadataRunning()) {
      return { tab: 'metadata', label: 'Tags & covers scan running', progress: this.tools.metadataTask()?.progress ?? 0 };
    }
    if (active !== 'midi_archive' && this.tools.midiArchiveRunning()) {
      return { tab: 'midi_archive', label: 'MIDI task running', progress: this.tools.midiArchiveTask()?.progress ?? 0 };
    }
    return null;
  });

  readonly lyricsScopeCount = computed(() => {
    const stats = this.tools.stats();
    if (!stats) return null;
    const scope = this.lyricsScope();
    const srcScope = this.hasHybridLibrary() ? this.lyricsSourceScope() : 'all';
    const studioTotal = this.studioSongCount();
    const midiTotal = this.standaloneMidiCount();
    const sLyr = stats.studio_lyrics;
    if (srcScope === 'studio' && sLyr) {
      if (scope === 'missing') return sLyr.none;
      if (scope === 'upgrade') return sLyr.none + sLyr.line;
      return studioTotal;
    }
    if (srcScope === 'midi' && sLyr) {
      if (scope === 'missing') return Math.max(0, stats.lyrics.none - sLyr.none);
      if (scope === 'upgrade') {
        return Math.max(0, stats.lyrics.none + stats.lyrics.line - (sLyr.none + sLyr.line));
      }
      return midiTotal;
    }
    if (scope === 'missing') return stats.lyrics.none;
    if (scope === 'upgrade') return stats.lyrics.none + stats.lyrics.line;
    return stats.total_songs;
  });

  readonly missingCoversCount = computed(() => {
    const stats = this.tools.stats();
    if (!stats) return 0;
    const srcScope = this.hasHybridLibrary() ? this.metadataSourceScope() : 'all';
    if (srcScope === 'studio' && stats.health.studio_missing_covers !== undefined) {
      return stats.health.studio_missing_covers;
    }
    if (srcScope === 'midi' && stats.health.studio_missing_covers !== undefined) {
      return Math.max(0, stats.health.missing_covers - stats.health.studio_missing_covers);
    }
    return stats.health.missing_covers;
  });

  readonly activeAnalysisPreset = computed<'vocal' | 'full' | 'stems' | null>(() => {
    const o = this.analysisOptions();
    if (o.vocal_range && !o.musical_key && !o.bpm && !o.replaygain && !o.save_karaoke_stems) {
      return 'vocal';
    }
    if (o.vocal_range && o.musical_key && o.bpm && o.replaygain && !o.save_karaoke_stems) {
      return 'full';
    }
    if (!o.vocal_range && !o.musical_key && !o.bpm && !o.replaygain && !!o.save_karaoke_stems) {
      return 'stems';
    }
    return null;
  });

  readonly midiRealignRunning = computed(
    () => this.tools.midiArchiveRunning() && this.tools.midiArchiveTask()?.mode === 'realign',
  );

  readonly midiScanRunning = computed(
    () => this.tools.midiArchiveRunning() && this.tools.midiArchiveTask()?.mode !== 'realign',
  );

  readonly canStartAnalysis = computed(() => {
    const opts = this.analysisOptions();
    return (
      !this.tools.analysisRunning() &&
      (opts.vocal_range ||
        opts.musical_key ||
        opts.bpm ||
        opts.replaygain ||
        !!opts.save_karaoke_stems)
    );
  });

  readonly analysisActionLabel = computed(() => {
    const opts = this.analysisOptions();
    const onlyStemUpgrade =
      !!opts.save_karaoke_stems &&
      !opts.vocal_range &&
      !opts.musical_key &&
      !opts.bpm &&
      !opts.replaygain;

    if (this.tools.analysisRunning()) {
      return onlyStemUpgrade ? 'Upgrading stems…' : 'Analyzing…';
    }
    if (onlyStemUpgrade) return 'Upgrade to 3-Stem';
    return opts.save_karaoke_stems ? 'Analyze & upgrade stems' : 'Run analysis';
  });

  readonly selectedProposalCount = computed(() => this.tools.selectedProposalKeys().size);

  ngOnInit(): void {
    this.tools.refreshStats();
    this.tools.syncActiveTasks();
  }

  missingForAnalysisField(field: 'vocal_range' | 'musical_key' | 'bpm' | 'replaygain'): number {
    const stats = this.tools.stats();
    if (!stats || stats.total_songs === 0) return 0;
    const studioTotal = this.studioSongCount();
    const audioDenom = studioTotal > 0 ? studioTotal : stats.total_songs;
    const a = stats.analysis;
    const srcScope = this.hasHybridLibrary() ? this.analysisSourceScope() : 'all';
    if (field === 'vocal_range') {
      if (srcScope === 'studio') {
        const done = a.studio_vocal_profile ?? a.studio_vocal_range ?? a.vocal_range;
        return Math.max(0, audioDenom - done);
      }
      if (srcScope === 'midi') {
        const midiTotal = this.standaloneMidiCount();
        const studioRanges = a.studio_vocal_range ?? 0;
        const midiRanges = Math.max(0, a.vocal_range - studioRanges);
        return Math.max(0, midiTotal - midiRanges);
      }
      const midiTotal = this.standaloneMidiCount();
      const studioMissing = Math.max(0, audioDenom - (a.studio_vocal_profile ?? a.vocal_range));
      const midiRanges = Math.max(0, a.vocal_range - (a.studio_vocal_range ?? 0));
      const midiMissing = Math.max(0, midiTotal - midiRanges);
      return studioMissing + midiMissing;
    }
    if (srcScope === 'midi') return 0;
    if (field === 'replaygain') {
      return Math.max(0, audioDenom - a.replaygain);
    }
    if (field === 'musical_key') {
      const done = studioTotal > 0 && a.studio_musical_key !== undefined ? a.studio_musical_key : a.musical_key;
      return Math.max(0, audioDenom - done);
    }
    const done = studioTotal > 0 && a.studio_bpm !== undefined ? a.studio_bpm : a.bpm;
    return Math.max(0, audioDenom - done);
  }

  setAnalysisSourceScope(scope: BatchSourceScope): void {
    if (this.tools.analysisRunning()) return;
    this.tools.setAnalysisOption('source_scope', scope);
  }

  openProcessingQueue(): void {
    this.layout.openQueue(true, 'processing');
  }

  applyAnalysisPreset(preset: 'vocal' | 'full' | 'stems'): void {
    if (this.tools.analysisRunning()) return;
    if (preset === 'vocal') {
      this.tools.setAnalysisOption('vocal_range', true);
      this.tools.setAnalysisOption('musical_key', false);
      this.tools.setAnalysisOption('bpm', false);
      this.tools.setAnalysisOption('replaygain', false);
      this.tools.setAnalysisOption('save_karaoke_stems', false);
    } else if (preset === 'full') {
      this.tools.setAnalysisOption('vocal_range', true);
      this.tools.setAnalysisOption('musical_key', true);
      this.tools.setAnalysisOption('bpm', true);
      this.tools.setAnalysisOption('replaygain', true);
      this.tools.setAnalysisOption('save_karaoke_stems', false);
    } else {
      this.tools.setAnalysisOption('vocal_range', false);
      this.tools.setAnalysisOption('musical_key', false);
      this.tools.setAnalysisOption('bpm', false);
      this.tools.setAnalysisOption('replaygain', false);
      this.tools.setAnalysisOption('save_karaoke_stems', true);
    }
  }

  jumpToReadinessMetric(metric: ReadinessMetric): void {
    this.activeTab.set(metric.actionTab);
    if (metric.id === 'karaoke_3stem' && !this.tools.analysisRunning()) {
      this.applyAnalysisPreset('stems');
      this.tools.setAnalysisOption('missing_only', true);
      this.tools.setAnalysisOption('source_scope', 'studio');
      return;
    }
    if (metric.analysisKey && !this.tools.analysisRunning()) {
      this.tools.setAnalysisOption('vocal_range', metric.analysisKey === 'vocal_range');
      this.tools.setAnalysisOption('musical_key', metric.analysisKey === 'musical_key');
      this.tools.setAnalysisOption('bpm', metric.analysisKey === 'bpm');
      this.tools.setAnalysisOption('replaygain', metric.analysisKey === 'replaygain');
      this.tools.setAnalysisOption('save_karaoke_stems', false);
      this.tools.setAnalysisOption('missing_only', true);
    }
  }

  jumpToLyricsUpgrade(): void {
    const stats = this.tools.stats();
    this.activeTab.set('lyrics');
    if (stats && stats.lyrics.line > 0) {
      this.lyricsScope.set('upgrade');
    } else {
      this.lyricsScope.set('missing');
    }
  }

  setAnalysisOption(field: keyof BatchSongAnalysisOptions, value: boolean): void {
    this.tools.setAnalysisOption(field, value);
  }

  toggleAnalysisField(field: 'vocal_range' | 'musical_key' | 'bpm' | 'replaygain'): void {
    if (this.tools.analysisRunning()) return;
    this.tools.setAnalysisOption(field, !this.analysisOptions()[field]);
  }

  onAnalysisKeyToggle(
    event: Event,
    field: 'vocal_range' | 'musical_key' | 'bpm' | 'replaygain',
  ): void {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    this.toggleAnalysisField(field);
  }

  toggleMetadataField(fieldId: string): void {
    if (this.tools.metadataRunning()) return;
    this.tools.toggleMetadataField(fieldId);
  }

  startAnalysis(): void {
    if (!this.canStartAnalysis()) return;
    const opts = this.analysisOptions();
    this.tools.startAnalysis({
      ...opts,
      source_scope: this.hasHybridLibrary() ? (opts.source_scope ?? 'studio') : 'all',
    });
  }

  startLyrics(): void {
    this.tools.startBatchLyrics(this.lyricsScope(), this.lyricsIncludeLocked(), {
      source_scope: this.hasHybridLibrary() ? this.lyricsSourceScope() : 'all',
    });
  }

  startMetadata(): void {
    this.tools.startBatchMetadata({
      fields: this.metadataFields(),
      conflict_policy: this.metadataConflictPolicy(),
      dry_run: this.metadataDryRun(),
      source_scope: this.hasHybridLibrary() ? this.metadataSourceScope() : 'all',
    });
  }

  startQuickCovers(): void {
    this.tools.startBatchCovers(false, this.metadataDryRun(), {
      source_scope: this.hasHybridLibrary() ? this.metadataSourceScope() : 'all',
    });
  }

  startMidiArchive(forceApply = false): void {
    if (forceApply) {
      this.tools.startBatchMidiArchive({ dry_run: false });
      return;
    }
    this.tools.startBatchMidiArchive();
  }

  startMidiRealign(): void {
    this.tools.startBatchMidiRealign(true);
  }

  midiMatchLabel(item: MidiArchiveProposal): string {
    if (item.match_type === 'exact') return 'Exact match';
    if (item.match_type === 'primary_artist') return 'Artist match';
    if (item.match_type === 'title_verified') return 'Lyric verified';
    if (item.match_type === 'lyric_shingle') return 'Lyric match';
    return item.match_type;
  }

  midiProposalKey(item: MidiArchiveProposal): string {
    return `${item.artist}\u0000${item.album}\u0000${item.title}\u0000${item.midi_file}`;
  }

  isProposalSelected(p: MetadataProposal): boolean {
    return this.tools.selectedProposalKeys().has(proposalKey(p));
  }

  proposalKeyOf(p: MetadataProposal): string {
    return proposalKey(p);
  }

  proposedEntries(p: MetadataProposal): { label: string; value: string }[] {
    const labels: Record<string, string> = {
      title: 'Title',
      artist: 'Artist',
      album: 'Album',
      genre: 'Genre',
      year: 'Year',
      track_number: 'Track',
      disc_number: 'Disc',
    };
    return Object.entries(p.proposed)
      .filter(([key]) => key !== 'cover_url')
      .map(([key, value]) => ({ label: labels[key] ?? key, value: String(value) }));
  }

  proposedCoverUrl(p: MetadataProposal): string | null {
    const raw = p.proposed['cover_url'];
    return typeof raw === 'string' ? raw : null;
  }

  formatBytes(bytes: number | null | undefined): string {
    if (!bytes || !Number.isFinite(bytes)) return '0 MB';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let val = bytes;
    let u = 0;
    while (val >= 1024 && u < units.length - 1) {
      val /= 1024;
      u++;
    }
    return `${val.toFixed(u >= 2 ? 1 : 0)} ${units[u]}`;
  }

  formatDuration(totalSeconds: number | null | undefined): string {
    if (!totalSeconds || !Number.isFinite(totalSeconds)) return '0m';
    const hrs = Math.floor(totalSeconds / 3600);
    const mins = Math.round((totalSeconds % 3600) / 60);
    return hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
  }

  formatSummary(formats: Record<string, number>): string {
    const parts = Object.entries(formats)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([fmt, count]) => `${count.toLocaleString()} ${fmt.toUpperCase()}`);
    return parts.length ? parts.join(' · ') : 'No tracks';
  }
}