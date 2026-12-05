import { TitleCasePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  output,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucideFileAudio,
  LucideFolderOpen,
  LucideImage,
  LucideMusic,
  LucideRefreshCw,
  LucideSparkles,
  LucideTag,
  LucideTrash2,
} from '@lucide/angular';
import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { Tooltip } from '../../../../shared/directives/tooltip';
import {
  BatchSongAnalysisOptions,
  MetadataProposal,
  MidiArchiveProposal,
} from '../../../../shared/services/songs.service';
import { LibraryToolsService, proposalKey } from '../../data-access/library-tools.service';

interface AnalysisFieldChoice {
  key: 'vocal_range' | 'musical_key' | 'bpm' | 'replaygain';
  label: string;
  tip: string;
}

interface MetadataFieldChoice {
  id: string;
  label: string;
}

const ANALYSIS_FIELD_CHOICES: readonly AnalysisFieldChoice[] = [
  {
    key: 'vocal_range',
    label: 'Vocal range & FX',
    tip: 'Extracts vocal range, duet part ranges, lyrics auto-sync, and 11-effect v2 vocal FX curves from the vocal stem.',
  },
  {
    key: 'musical_key',
    label: 'Musical key',
    tip: 'Harmonic-filtered musical key and Camelot estimate from instrumental or master audio.',
  },
  {
    key: 'bpm',
    label: 'BPM / Tempo',
    tip: 'Estimates song tempo from percussive onset strength with octave correction and aligns delay FX detection.',
  },
  {
    key: 'replaygain',
    label: 'ReplayGain',
    tip: 'Measures integrated LUFS loudness and writes ReplayGain tags across stems.',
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
  selector: 'app-library-analysis-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    TitleCasePipe,
    InfoTip,
    Tooltip,
    LucideCheck,
    LucideFileAudio,
    LucideFolderOpen,
    LucideImage,
    LucideMusic,
    LucideRefreshCw,
    LucideSparkles,
    LucideTag,
    LucideTrash2,
  ],
  templateUrl: './library-analysis-panel.html',
  styleUrl: './library-analysis-panel.scss',
})
export class LibraryAnalysisPanel implements OnInit {
  readonly tools = inject(LibraryToolsService);
  readonly browseMidiArchive = output<void>();

  readonly activeTab = this.tools.activeTab;
  readonly analysisOptions = this.tools.analysisOptions;
  readonly lyricsScope = this.tools.lyricsScope;
  readonly lyricsIncludeLocked = this.tools.lyricsIncludeLocked;
  readonly metadataFields = this.tools.metadataFields;
  readonly metadataConflictPolicy = this.tools.metadataConflictPolicy;
  readonly metadataDryRun = this.tools.metadataDryRun;

  readonly midiArchivePath = this.tools.midiArchivePath;
  readonly midiArchiveMode = this.tools.midiArchiveMode;
  readonly midiOverwriteExisting = this.tools.midiOverwriteExisting;
  readonly midiIncludePossible = this.tools.midiIncludePossible;
  readonly midiVerifyTitleOnly = this.tools.midiVerifyTitleOnly;
  readonly midiMaxStandalone = this.tools.midiMaxStandalone;
  readonly midiArchiveDryRun = this.tools.midiArchiveDryRun;

  readonly analysisChoices = ANALYSIS_FIELD_CHOICES;
  readonly metadataFieldChoices = METADATA_FIELD_CHOICES;
  readonly standaloneLimitOptions = STANDALONE_LIMIT_OPTIONS;

  readonly hybridMidiCount = computed(() => {
    const a = this.tools.stats()?.analysis;
    if (!a) return 0;
    return Math.max(0, (a.midi_karaoke ?? 0) - (a.standalone_midi ?? 0));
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
    return onlyStemUpgrade ? 'Upgrade stems' : 'Run analysis';
  });

  readonly selectedProposalCount = computed(() => this.tools.selectedProposalKeys().size);

  readonly lyricsCoverage = computed(() => {
    const stats = this.tools.stats();
    if (!stats || !stats.total_songs) {
      return { wordPct: 0, linePct: 0, nonePct: 0 };
    }
    const total = stats.total_songs;
    return {
      wordPct: Math.round((stats.lyrics.word / total) * 100),
      linePct: Math.round((stats.lyrics.line / total) * 100),
      nonePct: Math.round((stats.lyrics.none / total) * 100),
    };
  });

  ngOnInit(): void {
    this.tools.refreshStats();
    this.tools.syncActiveTasks();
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
    this.tools.startAnalysis(this.analysisOptions());
  }

  startLyrics(): void {
    this.tools.startBatchLyrics(this.lyricsScope(), this.lyricsIncludeLocked());
  }

  startMetadata(): void {
    this.tools.startBatchMetadata({
      fields: this.metadataFields(),
      conflict_policy: this.metadataConflictPolicy(),
      dry_run: this.metadataDryRun(),
    });
  }

  startQuickCovers(): void {
    this.tools.startBatchCovers(false, this.metadataDryRun());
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
      .map(([fmt, count]) => `${count} ${fmt.toUpperCase()}`);
    return parts.length ? parts.join(' · ') : 'No tracks';
  }
}