import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import {
  LucideListPlus,
  LucideMoreHorizontal,
  LucideSearch,
  LucideSkipForward,
  LucideX,
} from '@lucide/angular';

import { LibraryService, SearchHit } from '../../services/library.service';
import { EntryActionsService } from '../../services/entry-actions.service';
import { PlaylistsService } from '../../services/playlists.service';
import { EntryAction, EntryMenu } from '../entry-menu/entry-menu';
import { Tooltip } from '../../directives/tooltip';
import { songArtist, songTitle } from '../../services/songs.service';
import { PlaybackActions, isPlayable } from '../../services/playback-actions.service';
import { setQueueItemDragImage, writeDragPayload } from '../../util/drag-payload';
import { sizedImageUrl } from '../../util/image-url';
import { LayoutService } from '../../services/layout.service';
import { ArtistInfoService } from '../../services/artist-info.service';

@Component({
  selector: 'app-search-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CdkConnectedOverlay,
    CdkOverlayOrigin,
    LucideSearch,
    LucideX,
    LucideSkipForward,
    LucideListPlus,
    LucideMoreHorizontal,
    EntryMenu,
    Tooltip,
  ],
  templateUrl: './search-bar.html',
  styleUrl: './search-bar.scss',
})
export class SearchBar {
  private static nextInstanceId = 0;

  private readonly library = inject(LibraryService);
  private readonly actions = inject(PlaybackActions);
  private readonly layout = inject(LayoutService);
  private readonly entryActions = inject(EntryActionsService);
  private readonly playlistsService = inject(PlaylistsService);
  private readonly artistInfo = inject(ArtistInfoService);
  readonly playlists = this.playlistsService.playlists;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');
  private readonly sharedMenu = viewChild<EntryMenu>('sharedMenu');

  readonly menuPopupId = `search-entry-menu:${++SearchBar.nextInstanceId}`;
  readonly placeholder = input('Search catalog…');
  readonly query = signal('');
  readonly focused = signal(false);
  readonly activeIndex = signal(0);
  readonly menuHit = signal<SearchHit | null>(null);

  readonly hits = computed<SearchHit[]>(() =>
    this.library.search(this.query()).map((hit) => this.withArtistPhoto(hit)),
  );
  readonly open = computed(() => this.focused() && this.query().trim().length > 0);
  readonly menuPlayable = computed(() => {
    const hit = this.menuHit();
    return hit ? hit.songs.some(isPlayable) : false;
  });

  constructor() {
    effect(() => {
      if (!this.open()) return;
      for (const hit of this.hits()) {
        if (hit.kind === 'artist') this.artistInfo.request(hit.title, hit.songs[0]?.artist);
      }
    });
  }

kindLabel(kind: SearchHit['kind']): string | null {
    switch (kind) {
      case 'album': return 'Album';
      case 'artist': return 'Artist';
      case 'playlist': return 'Playlist';
      default: return null;
    }
  }

  hitPlayable(hit: SearchHit): boolean {
    return hit.songs.some(isPlayable);
  }

  onFocus(): void {
    this.focused.set(true);
    void this.library.load();
    this.playlistsService.refresh();
  }

  onInput(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
    this.activeIndex.set(0);
  }

  clear(input: HTMLInputElement): void {
    this.query.set('');
    input.focus();
  }

  onKeydown(event: KeyboardEvent): void {
    const count = this.hits().length;
    if (event.key === 'ArrowDown' && count) {
      event.preventDefault();
      this.activeIndex.update((i) => (i + 1) % count);
      this.scrollActiveHitIntoView();
    } else if (event.key === 'ArrowUp' && count) {
      event.preventDefault();
      this.activeIndex.update((i) => (i - 1 + count) % count);
      this.scrollActiveHitIntoView();
    } else if (event.key === 'Enter' && count) {
      event.preventDefault();
      this.activate(this.hits()[this.activeIndex()]);
    } else if (event.key === 'Escape') {
      (event.target as HTMLInputElement).blur();
      this.focused.set(false);
    }
  }

  private scrollActiveHitIntoView(): void {
    requestAnimationFrame(() => {
      document
        .querySelector('.kanta-search-pane .results li.active')
        ?.scrollIntoView({ block: 'nearest' });
    });
  }

  @HostListener('document:keydown', ['$event'])
  onGlobalSearchShortcut(event: KeyboardEvent): void {
    if (
      event.defaultPrevented
      || !(event.ctrlKey || event.metaKey)
      || event.altKey
      || event.shiftKey
      || event.key.toLowerCase() !== 'f'
    ) {
      return;
    }
    // Ignore hidden SearchBar instances (e.g., NowPlaying while Catalog is active).
    if (this.host.nativeElement.getClientRects().length === 0) return;
    const input = this.field()?.nativeElement;
    if (!input) return;
    event.preventDefault();
    input.focus();
    input.select();
  }

  @HostListener('document:pointerdown', ['$event'])
  onOutside(event: PointerEvent): void {
    const target = event.target as Node;
    const overlayPane = document.querySelector('.kanta-search-pane');
    const el = target instanceof Element ? target : null;
    const inPopup = !!el?.closest('.kanta-popup-pane, .kanta-submenu-pane');
    if (!this.host.nativeElement.contains(target) && !overlayPane?.contains(target) && !inPopup) {
      this.focused.set(false);
    }
  }

  activate(hit: SearchHit): void {
    this.focused.set(false);
    if (hit.kind === 'song') {
      void this.actions.playSongs(hit.songs);
    } else {
      this.entryActions.open(hit.key);
    }
  }

  openHitMenu(hit: SearchHit, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.menuHit.set(hit);
    setTimeout(() => {
      this.sharedMenu()?.openAt(event);
    }, 0);
  }

  quickAction(hit: SearchHit, action: 'play-next' | 'queue', event: MouseEvent): void {
    event.stopPropagation();
    if (!this.hitPlayable(hit)) return;
    this.entryActions.setAnchor(event.currentTarget as HTMLElement);
    this.onAction(hit, action);
  }

  onSharedMenuAction(action: EntryAction): void {
    const hit = this.menuHit();
    if (hit) this.onAction(hit, action);
  }

  private withArtistPhoto(hit: SearchHit): SearchHit {
    const rawCover = hit.kind === 'artist'
      ? (this.artistInfo.info(hit.title)?.photo_url ?? hit.coverUrl)
      : hit.coverUrl;
    return { ...hit, coverUrl: sizedImageUrl(rawCover, 128) };
  }

  onAction(hit: SearchHit, action: EntryAction): void {
    const target = { kind: hit.kind, title: hit.title, songs: hit.songs, playlistId: hit.playlistId };
    if (action === 'play' || action === 'shuffle' || action === 'open' || action === 'edit' || action.startsWith('go-')) {
      this.focused.set(false);
    }
    void this.entryActions.perform(target, action);
    if (action === 'queue' || action === 'play-next') this.layout.openQueue();
  }

  dragStart(event: DragEvent, hit: SearchHit): void {
    const playable = hit.songs.filter(isPlayable);
    if (!playable.length) {
      event.preventDefault();
      return;
    }
    writeDragPayload(event, playable);
    setQueueItemDragImage(event, {
      songs: playable.map((song) => ({
        title: hit.kind === 'song' ? songTitle(song) : hit.title,
        artist: hit.kind === 'song' ? songArtist(song) : hit.subtitle,
        coverUrl: hit.coverUrl,
      })),
    });
    this.layout.beginDrag(playable);
  }

  dragEnd(): void {
    this.layout.endDrag();
  }
}