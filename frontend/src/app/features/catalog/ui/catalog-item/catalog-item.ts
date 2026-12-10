import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import {
  LucideListPlus,
  LucideMoreHorizontal,
  LucideMusic,
  LucideSkipForward,
} from '@lucide/angular';

import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { EntryAction } from '../../../../shared/ui/entry-menu/entry-menu';
import { UserProfile } from '../../../../core/party/party-session.service';
import { CatalogEntry, formatTrackDuration } from '../../data-access/catalog-entries';
import { sizedImageUrl } from '../../../../shared/util/image-url';
import {
  isAlbumPlaceholder,
  isUnknownPlaceholder,
} from '../../../../shared/util/metadata-delimiters';
import { SongChip, buildSongChips } from '../../../../shared/util/song-chips';

export type { EntryAction };

export interface QuickEntryAction {
  action: EntryAction;
  anchor: HTMLElement;
}

@Component({
  selector: 'app-catalog-item',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Tooltip, LucideListPlus, LucideMoreHorizontal, LucideMusic, LucideSkipForward],
  templateUrl: './catalog-item.html',
  styleUrl: './catalog-item.scss',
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
export class CatalogItem {
  readonly entry = input.required<CatalogEntry>();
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

  readonly chips = computed<SongChip[]>(() => {
    const entry = this.entry();
    if (entry.kind !== 'song') return [];
    return buildSongChips(entry.songs[0], {
      includeSource: true,
      includeLyrics: true,
      includeNoLyrics: this.progress() === null,
      includeDuet: true,
      fitSinger: this.fitSinger(),
    });
  });

  readonly isMidiOnly = computed(
    () => this.entry().kind === 'song' && this.entry().songs[0]?.is_midi_only === true,
  );

  readonly isPlaceholderTitle = computed(() => {
    const entry = this.entry();
    return (
      entry.kind !== 'song' &&
      entry.kind !== 'playlist' &&
      isUnknownPlaceholder(entry.title)
    );
  });

  readonly isPlaceholderArtist = computed(
    () => this.entry().kind === 'song' && isUnknownPlaceholder(this.entry().artist),
  );

  readonly isPlaceholderAlbum = computed(
    () => this.entry().kind === 'song' && isAlbumPlaceholder(this.entry().album),
  );

  readonly isPlaceholderSubtitle = computed(() => {
    const entry = this.entry();
    return entry.kind === 'album' && isUnknownPlaceholder(entry.subtitle);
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
    return Array.from({ length: 4 }, (_, i) =>
      sizedImageUrl(covers[i % Math.max(covers.length, 1)], 256),
    );
  });
}