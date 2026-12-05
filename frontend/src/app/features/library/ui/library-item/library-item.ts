import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import {
  LucideListPlus,
  LucideMoreHorizontal,
  LucideMusic,
  LucideSkipForward,
} from '@lucide/angular';

import { Tooltip } from '../../../../shared/directives/tooltip';
import { EntryAction } from '../../../../shared/components/entry-menu/entry-menu';
import { UserProfile } from '../../../../shared/services/party-session.service';
import { LibraryEntry, formatTrackDuration } from '../../data/library-entries';
import { recommendSoloKey } from '../../../../shared/services/vocal-fit';
import { sizedImageUrl } from '../../../../shared/util/image-url';

export type { EntryAction };

export interface QuickEntryAction {
  action: EntryAction;
  anchor: HTMLElement;
}

@Component({
  selector: 'app-library-item',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Tooltip, LucideListPlus, LucideMoreHorizontal, LucideMusic, LucideSkipForward],
  templateUrl: './library-item.html',
  styleUrl: './library-item.scss',
  host: {
    '[class.grid]': "layout() === 'grid'",
    '[class.list]': "layout() === 'list'",
    '[class.is-song]': "entry().kind === 'song'",
    '[class.has-album-col]': "entry().kind === 'song' && showAlbum()",
    '[class.has-fit-singer]': '!!fitSinger()',
    '[class.selected]': 'selected()',
    '[class.current]': 'current()',
    '[class.processing]': 'progress() !== null',
    '[class.unavailable]': 'disabled()',
    '[attr.data-entry-key]': 'entry().key',
  },
})
export class LibraryItem {
  readonly entry = input.required<LibraryEntry>();
  readonly layout = input<'grid' | 'list'>('grid');
  readonly selected = input(false);
  readonly current = input(false);
  readonly disabled = input(false);
  readonly progress = input<number | null>(null);
  readonly fitSinger = input<UserProfile | null>(null);
  readonly showAlbum = input(true);

  readonly activate = output<MouseEvent | KeyboardEvent>();
  readonly quickAction = output<QuickEntryAction>();
  readonly menuRequested = output<MouseEvent>();
  readonly dragStarted = output<DragEvent>();
  readonly dragEnded = output<void>();
  readonly selectOnly = output<void>();

  onContextMenu(event: MouseEvent): void {
    if (this.progress() !== null) return;
    event.preventDefault();
    event.stopPropagation();
    if (!this.selected()) this.selectOnly.emit();
    this.menuRequested.emit(event);
  }

  onMoreClick(event: MouseEvent): void {
    event.stopPropagation();
    if (this.progress() !== null) return;
    if (!this.selected()) this.selectOnly.emit();
    this.menuRequested.emit(event);
  }

  onQuickAction(action: EntryAction, event: MouseEvent): void {
    event.stopPropagation();
    if (this.disabled() || this.progress() !== null) return;
    this.quickAction.emit({ action, anchor: event.currentTarget as HTMLElement });
  }

  onEnter(event: Event): void {
    this.activate.emit(event as KeyboardEvent);
  }

  readonly coverSrc = computed(() =>
    sizedImageUrl(this.entry().covers[0], this.layout() === 'list' ? 128 : 384),
  );

  readonly vocalFit = computed(() => {
    const entry = this.entry();
    const singer = this.fitSinger();
    return entry.kind === 'song' && singer
      ? recommendSoloKey(entry.songs[0], singer)
      : null;
  });

  readonly vocalFitLabel = computed(() => {
    const fit = this.vocalFit();
    if (!fit || fit.unanalyzed || fit.status === 'uncalibrated') return null;
    if (fit.status === 'natural') return 'Natural';
    if (fit.status === 'adjusted') return `${fit.semitones > 0 ? '+' : ''}${fit.semitones} st`;
    return fit.semitones < 0 ? 'High' : 'Low';
  });

  readonly lyricsLevel = computed(() =>
    this.entry().kind === 'song' ? (this.entry().songs[0]?.lyrics_level ?? 'none') : null,
  );
  readonly isDuet = computed(() =>
    this.entry().kind === 'song' && this.entry().songs[0]?.is_duet === true,
  );
  readonly isMidiOnly = computed(() =>
    this.entry().kind === 'song' && this.entry().songs[0]?.is_midi_only === true,
  );
  readonly isHybridMidi = computed(() => {
    const song = this.entry().kind === 'song' ? this.entry().songs[0] : null;
    return Boolean(song?.has_midi_karaoke && !song.is_midi_only);
  });
  readonly durationLabel = computed(() =>
    this.entry().kind === 'song' ? formatTrackDuration(this.entry().duration) : '',
  );
  readonly round = computed(() => this.entry().kind === 'artist');
  readonly mosaic = computed(
    () => ['playlist', 'genre'].includes(this.entry().kind) && this.entry().covers.length > 1,
  );
  readonly mosaicCovers = computed(() => {
    const covers = this.entry().covers;
    return Array.from({ length: 4 }, (_, i) => sizedImageUrl(covers[i % Math.max(covers.length, 1)], 256));
  });
}