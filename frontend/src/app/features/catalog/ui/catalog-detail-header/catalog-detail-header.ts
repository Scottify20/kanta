import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  NgZone,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  LucideListPlus,
  LucidePencil,
  LucidePlay,
  LucideShuffle,
  LucideSkipForward,
  LucideUser,
} from '@lucide/angular';

import { ArtistInfo } from '../../../../core/api/artist-info.service';
import { sizedImageUrl } from '../../../../shared/util/image-url';
import { CatalogEntry, formatRuntime } from '../../data-access/catalog-entries';

@Component({
  selector: 'app-catalog-detail-header',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    LucidePlay,
    LucideListPlus,
    LucidePencil,
    LucideShuffle,
    LucideSkipForward,
    LucideUser,
  ],
  templateUrl: './catalog-detail-header.html',
  styleUrl: './catalog-detail-header.scss',
})
export class CatalogDetailHeader {
  readonly entry = input.required<CatalogEntry>();
  readonly artistInfo = input<ArtistInfo | null>(null);
  readonly bioExpanded = signal(false);
  readonly bioOverflows = signal(false);

  readonly playAll = output<HTMLElement | void>();
  readonly shuffle = output<HTMLElement | void>();
  readonly addToQueue = output<HTMLElement | void>();
  readonly playNext = output<HTMLElement | void>();
  readonly editArtistPhoto = output<void>();

  private readonly bioEl = viewChild<ElementRef<HTMLParagraphElement>>('bioEl');
  private readonly ngZone = inject(NgZone);
  private readonly injector = inject(Injector);

  readonly kindLabel = computed(() => {
    switch (this.entry().kind) {
      case 'artist':
        return 'Artist';
      case 'album':
        return 'Album';
      case 'genre':
        return 'Genre';
      case 'playlist':
        return 'Playlist';
      default:
        return 'Catalog';
    }
  });

  readonly single = computed(() => this.entry().covers.length <= 1);
  readonly covers = computed(() => {
    const covers = this.entry().covers;
    const width = this.single() ? 768 : 384;
    return Array.from({ length: 4 }, (_, i) =>
      sizedImageUrl(covers[i % Math.max(covers.length, 1)] ?? null, width),
    );
  });

  readonly summary = computed(() => {
    const entry = this.entry();
    const songs = entry.songs;
    const seconds = songs.reduce((sum, song) => sum + (song.duration_seconds ?? 0), 0);
    const parts: string[] = [];
    if (entry.kind === 'album' && entry.artist) parts.push(entry.artist);
    if (entry.kind === 'album' && entry.year) parts.push(String(entry.year));
    parts.push(`${songs.length} ${songs.length === 1 ? 'song' : 'songs'}`);
    if (seconds) parts.push(formatRuntime(seconds));
    return parts.join(' · ');
  });

  readonly showBioToggle = computed(() => this.bioOverflows() || this.bioExpanded());
  readonly showBioMeta = computed(
    () => this.showBioToggle() || Boolean(this.artistInfo()?.sources?.length),
  );

  constructor() {
    // Collapse bio whenever the active artist or bio text changes.
    effect(() => {
      this.entry().key;
      this.artistInfo()?.bio;
      untracked(() => {
        this.bioExpanded.set(false);
        this.bioOverflows.set(false);
      });
    });

    // Re-measure real 3-line clamp overflow on text/layout resize.
    effect((onCleanup) => {
      const bio = this.artistInfo()?.bio;
      const el = this.bioEl()?.nativeElement;
      if (!bio || !el) {
        this.bioOverflows.set(false);
        return;
      }

      const measure = (): void => {
        if (!el.isConnected || untracked(() => this.bioExpanded())) return;
        const overflowing = el.scrollHeight > el.clientHeight + 1;
        if (overflowing !== untracked(() => this.bioOverflows())) {
          this.ngZone.run(() => this.bioOverflows.set(overflowing));
        }
      };

      let roFrame: number | null = null;
      const scheduleMeasure = (): void => {
        if (roFrame !== null) return;
        roFrame = requestAnimationFrame(() => {
          roFrame = null;
          measure();
        });
      };

      const observer =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
      this.ngZone.runOutsideAngular(() => observer?.observe(el));

      afterNextRender(() => measure(), { injector: this.injector });
      onCleanup(() => {
        if (roFrame !== null) cancelAnimationFrame(roFrame);
        observer?.disconnect();
      });
    });
  }
}