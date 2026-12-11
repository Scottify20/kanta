import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucideRefreshCw,
  LucideSearch,
  LucideTrash2,
  LucideUpload,
  LucideUser,
} from '@lucide/angular';
import { firstValueFrom } from 'rxjs';

import { InfoTip } from '../../ui/info-tip/info-tip';
import { Tooltip } from '../../directives/tooltip.directive';
import {
  ArtistInfoService,
  ArtistPhotoCandidate,
} from '../../../core/api/artist-info.service';
import { SettingsService } from '../../../core/api/settings.service';
import { SongManifest, songArtist } from '../../../core/api/songs.service';
import { sizedImageUrl } from '../../util/image-url';
import {
  canonicalArtistKey,
  isUnknownPlaceholder,
  splitMetadataValues,
} from '../../util/metadata-delimiters';
import { SongEditorTasksService } from '../../../core/catalog/song-editor-tasks.service';

type ArtistPhotoSourceId = 'deezer' | 'audiodb' | 'wikipedia';

const MAX_ARTIST_PHOTO_BYTES = 15 * 1024 * 1024;
const PHOTO_SOURCES: readonly { id: ArtistPhotoSourceId; label: string }[] = [
  { id: 'deezer', label: 'Deezer' },
  { id: 'audiodb', label: 'TheAudioDB' },
  { id: 'wikipedia', label: 'Wikipedia' },
];

const pendingArtistPhotoTarget = signal<string | null>(null);

/**
 * Queues a specific artist name to pre-select in `<app-artist-photo-panel>` the next time
 * the Metadata Editor opens (e.g. when clicking "Edit artist photo" on a featured artist's page).
 */
export function requestArtistPhotoTarget(artistName: string | null): void {
  const cleaned = artistName?.trim() || null;
  pendingArtistPhotoTarget.set(cleaned && !isUnknownPlaceholder(cleaned) ? cleaned : null);
}

@Component({
  selector: 'app-artist-photo-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    InfoTip,
    Tooltip,
    LucideCheck,
    LucideRefreshCw,
    LucideSearch,
    LucideTrash2,
    LucideUpload,
    LucideUser,
  ],
  template: `
    <section class="group">
      <header class="group-head">
        <svg lucideUser [size]="15" aria-hidden="true"></svg>
        <h3>Artist photo</h3>
        <app-info-tip
          text="Updates the artist portrait shown in the Artists tab, Artist detail page, and Search results. Drop an image or search Deezer, TheAudioDB, and Wikipedia."
        />
      </header>

      <div class="group-card">
        @if (songArtists().length > 1) {
          <div class="artist-chips" role="radiogroup" aria-label="Choose artist to edit photo">
            @for (artist of songArtists(); track artist) {
              <button
                type="button"
                role="radio"
                class="chip-toggle"
                [class.selected]="selectedArtist() === artist"
                [attr.aria-checked]="selectedArtist() === artist"
                (click)="selectArtist(artist)"
              >
                <span>{{ artist }}</span>
              </button>
            }
          </div>
        }

        @if (!selectedArtist()) {
          <p class="empty-note">
            Set a real artist name in Details before assigning an artist photo.
          </p>
        } @else {
          <div class="media-preview-row">
            <div
              class="media-drop-preview is-round"
              [class.is-over]="over()"
              role="button"
              tabindex="0"
              aria-label="Drop or click to upload artist photo"
              (dragover)="onDragOver($event)"
              (dragleave)="onDragLeave($event)"
              (drop)="onDrop($event)"
              (click)="photoPicker.click()"
              (keydown.enter)="photoPicker.click()"
              (keydown.space)="photoPicker.click(); $event.preventDefault()"
            >
              @if (currentPhotoUrl(); as url) {
                <img [src]="url" [alt]="selectedArtist() + ' portrait'" decoding="async" />
              } @else {
                <svg lucideUser [size]="28" aria-hidden="true"></svg>
              }
              @if (busy()) {
                <div class="media-loading">
                  <svg lucideRefreshCw [size]="16" class="spin" aria-hidden="true"></svg>
                </div>
              }
            </div>

            <div class="media-meta">
              <strong>{{ selectedArtist() }}</strong>
              <small>
                {{
                  currentPhotoUrl()
                    ? 'Drop an image on the portrait or search providers below to replace.'
                    : 'No artist portrait cached yet. Upload an image or search online below.'
                }}
              </small>
              <div class="media-actions">
                <button
                  type="button"
                  class="pill-btn is-compact"
                  [disabled]="busy()"
                  (click)="photoPicker.click()"
                >
                  <svg lucideUpload [size]="13" aria-hidden="true"></svg>
                  <span>{{ busy() && !applyingUrl() ? 'Uploading…' : 'Upload image' }}</span>
                </button>
                @if (currentPhotoUrl()) {
                  <button
                    type="button"
                    class="pill-btn is-compact danger-soft"
                    appTooltip="Remove cached artist photo"
                    [disabled]="busy()"
                    (click)="removePhoto()"
                  >
                    <svg lucideTrash2 [size]="13" aria-hidden="true"></svg>
                    <span>Remove</span>
                  </button>
                }
              </div>
            </div>
          </div>

          <input
            #photoPicker
            class="visually-hidden"
            type="file"
            accept="image/*"
            [disabled]="busy()"
            (change)="onPicked($event)"
          />

          <div class="hairline"></div>

          <form class="search-controls" (ngSubmit)="searchOnline()">
            <div class="search-input-row">
              <input
                type="text"
                name="artistPhotoQuery"
                placeholder="Search artist name…"
                [ngModel]="queryName()"
                (ngModelChange)="queryName.set($event)"
              />
              <button
                type="submit"
                class="pill-btn primary is-compact"
                [disabled]="searching() || busy()"
              >
                @if (searching()) {
                  <svg lucideRefreshCw [size]="13" class="spin" aria-hidden="true"></svg>
                  <span>Searching…</span>
                } @else {
                  <svg lucideSearch [size]="13" aria-hidden="true"></svg>
                  <span>Search photos</span>
                }
              </button>
            </div>

            <div class="source-chips" role="group" aria-label="Artist photo sources">
              @for (src of sources; track src.id) {
                <button
                  type="button"
                  class="chip-toggle"
                  [class.selected]="enabledSources()[src.id]"
                  [attr.aria-pressed]="enabledSources()[src.id]"
                  (click)="toggleSource(src.id)"
                >
                  @if (enabledSources()[src.id]) {
                    <svg lucideCheck [size]="11" aria-hidden="true"></svg>
                  }
                  <span>{{ src.label }}</span>
                </button>
              }
            </div>
          </form>

          @if (candidates().length) {
            <div class="results-grid" role="list" aria-label="Artist photo candidates">
              @for (cand of candidates(); track cand.id) {
                <button
                  type="button"
                  class="result-card"
                  role="listitem"
                  [class.is-applying]="applyingUrl() === cand.url"
                  [disabled]="busy()"
                  [appTooltip]="cand.artist + ' · ' + cand.source + ' (' + cand.label + ')'"
                  (click)="applyCandidate(cand)"
                >
                  <div class="result-art">
                    <img
                      [src]="cand.preview_url || cand.url"
                      [alt]="cand.artist"
                      loading="lazy"
                      decoding="async"
                    />
                    <span class="source-pill">{{ cand.source }}</span>
                    <span class="apply-overlay">
                      @if (applyingUrl() === cand.url) {
                        <svg lucideRefreshCw [size]="17" class="spin" aria-hidden="true"></svg>
                        <span>Applying…</span>
                      } @else {
                        <svg lucideCheck [size]="17" aria-hidden="true"></svg>
                        <span>Use photo</span>
                      }
                    </span>
                  </div>
                  <div class="result-meta">
                    <strong [attr.title]="cand.artist">{{ cand.artist }}</strong>
                    <small>{{ cand.label }}</small>
                  </div>
                </button>
              }
            </div>
          } @else if (searched() && !searching()) {
            <p class="empty-note">No artist photos found. Try adjusting the search name or upload an image.</p>
          }

          @if (error()) {
            <p class="panel-error" role="alert">{{ error() }}</p>
          }
        }
      </div>
    </section>
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }

    .visually-hidden {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    .group {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 0.6rem;
    }

    .group-head {
      display: flex;
      align-items: center;
      gap: 0.48rem;
      padding-inline: 0.25rem;

      > svg {
        color: rgba(255, 255, 255, 0.78);
        flex: none;
      }

      h3 {
        margin: 0;
        color: rgba(255, 255, 255, 0.88);
        font-size: 0.78rem;
        font-weight: 650;
        line-height: 1;
        letter-spacing: 0.045em;
        text-transform: uppercase;
      }
    }

    .group-card {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 0.88rem;
      padding: 1.05rem 1.15rem;
      border-radius: 1.15rem;
      background: rgba(255, 255, 255, 0.07);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.15);
    }

    .artist-chips,
    .source-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
    }

    .chip-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      height: 1.9rem;
      padding: 0 0.72rem;
      border: 0;
      border-radius: 99rem;
      color: rgba(255, 255, 255, 0.7);
      background: rgba(255, 255, 255, 0.075);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12);
      font: inherit;
      font-size: 0.74rem;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease;

      &:hover {
        color: #fff;
        background: rgba(255, 255, 255, 0.14);
      }

      &.selected {
        color: #fff;
        background: rgba(255, 255, 255, 0.2);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.3);
      }
    }

    .media-preview-row {
      display: flex;
      align-items: center;
      gap: 1.05rem;
      min-width: 0;
    }

    .media-drop-preview {
      position: relative;
      display: grid;
      place-items: center;
      flex: none;
      width: 6.2rem;
      height: 6.2rem;
      border-radius: 50%;
      overflow: hidden;
      color: rgba(255, 255, 255, 0.5);
      background: rgba(255, 255, 255, 0.1);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.26),
        0 8px 20px rgba(0, 0, 0, 0.28);
      cursor: pointer;
      transition: transform 160ms var(--ease-spring-soft), box-shadow 160ms ease;

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }

      &:hover,
      &.is-over {
        transform: scale(1.03);
        box-shadow:
          0 0 0 2px rgba(255, 255, 255, 0.56),
          0 10px 24px rgba(0, 0, 0, 0.34);
      }
    }

    .media-loading {
      position: absolute;
      inset: 0;
      display: grid;
      place-items: center;
      color: #fff;
      background: rgba(14, 17, 22, 0.62);
      backdrop-filter: var(--glass-blur-override, blur(4px));
      -webkit-backdrop-filter: var(--glass-blur-override, blur(4px));
    }

    :host-context([data-reduced-glass='true']) .media-loading {
      background: rgba(16, 20, 28, 0.88);
    }

    .media-meta {
      display: grid;
      gap: 0.25rem;
      min-width: 0;
      flex: 1;

      strong {
        color: #fff;
        font-size: 0.94rem;
        font-weight: 650;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      small {
        color: rgba(255, 255, 255, 0.58);
        font-size: 0.76rem;
        line-height: 1.42;
      }
    }

    .media-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 0.44rem;
      margin-top: 0.28rem;
    }

    .hairline {
      height: 1px;
      background: rgba(255, 255, 255, 0.09);
    }

    .search-controls {
      display: grid;
      gap: 0.6rem;
    }

    .search-input-row {
      display: flex;
      gap: 0.55rem;
      min-width: 0;

      input {
        flex: 1;
        min-width: 0;
        height: 2.25rem;
        box-sizing: border-box;
        padding: 0 0.78rem;
        border: 0;
        border-radius: 0.78rem;
        outline: none;
        color: #fff;
        background: rgba(255, 255, 255, 0.09);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16);
        font: inherit;
        font-size: 0.82rem;

        &:hover {
          background: rgba(255, 255, 255, 0.125);
        }

        &:focus {
          background: rgba(255, 255, 255, 0.155);
          box-shadow:
            inset 0 1px 0 rgba(255, 255, 255, 0.32),
            inset 0 0 0 1px rgba(255, 255, 255, 0.25);
        }
      }
    }

    .results-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 0.58rem;
    }

    .result-card {
      display: grid;
      gap: 0.38rem;
      padding: 0.38rem;
      border: 0;
      border-radius: 0.9rem;
      text-align: left;
      color: inherit;
      background: rgba(255, 255, 255, 0.065);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.13);
      font: inherit;
      cursor: pointer;
      transition:
        background-color 150ms ease,
        box-shadow 150ms ease,
        transform 140ms var(--ease-spring-soft);

      &:hover:not(:disabled) {
        background: rgba(255, 255, 255, 0.13);
        transform: translateY(-2px);

        .apply-overlay {
          opacity: 1;
        }
      }

      &:active:not(:disabled) {
        transform: scale(0.97);
      }

      &.is-applying .apply-overlay {
        opacity: 1;
      }

      &:disabled:not(.is-applying) {
        opacity: 0.5;
        cursor: default;
      }
    }

    .result-art {
      position: relative;
      display: block;
      width: 100%;
      aspect-ratio: 1;
      border-radius: 0.65rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.08);

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
    }

    .source-pill {
      position: absolute;
      top: 0.34rem;
      left: 0.34rem;
      padding: 0.12rem 0.42rem;
      border-radius: 99rem;
      background: rgba(18, 18, 18, 0.74);
      backdrop-filter: var(--glass-blur-override, blur(8px));
      -webkit-backdrop-filter: var(--glass-blur-override, blur(8px));
      color: rgba(255, 255, 255, 0.92);
      font-size: 0.61rem;
      font-weight: 650;
    }

    .apply-overlay {
      position: absolute;
      inset: 0;
      display: grid;
      place-content: center;
      justify-items: center;
      gap: 0.2rem;
      background: rgba(14, 17, 22, 0.62);
      backdrop-filter: var(--glass-blur-override, blur(4px));
      -webkit-backdrop-filter: var(--glass-blur-override, blur(4px));
      color: #fff;
      font-size: 0.72rem;
      font-weight: 650;
      opacity: 0;
      transition: opacity 140ms ease;
    }

    :host-context([data-reduced-glass='true']) {
      .source-pill {
        background: rgba(16, 20, 28, 0.92);
      }

      .apply-overlay {
        background: rgba(16, 20, 28, 0.86);
      }
    }

    .result-meta {
      display: grid;
      gap: 0.05rem;
      min-width: 0;
      padding: 0 0.12rem 0.08rem;

      strong {
        color: rgba(255, 255, 255, 0.94);
        font-size: 0.73rem;
        font-weight: 620;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      small {
        color: rgba(255, 255, 255, 0.56);
        font-size: 0.67rem;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .pill-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.36rem;
      height: 2.08rem;
      padding: 0 0.86rem;
      border: 0;
      border-radius: 99rem;
      color: rgba(255, 255, 255, 0.92);
      background: rgba(255, 255, 255, 0.11);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18);
      font: inherit;
      font-size: 0.76rem;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 150ms ease, transform 130ms var(--ease-spring-soft);

      &.primary {
        color: #fff;
        background: var(--liquid-glass-cta);
        box-shadow: var(--liquid-glass-cta-sheen);

        &:hover:not(:disabled) {
          background: var(--liquid-glass-cta-hover);
        }
      }

      &.danger-soft {
        color: #ffc2ba;
        background: rgba(255, 92, 92, 0.18);

        &:hover:not(:disabled) {
          color: #ffe0dc;
          background: rgba(255, 92, 92, 0.28);
        }
      }

      &:hover:not(:disabled) {
        color: #fff;
        background: rgba(255, 255, 255, 0.19);
      }

      &:active:not(:disabled) {
        transform: scale(0.96);
      }

      &:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }
    }

    .empty-note {
      margin: 0;
      color: rgba(255, 255, 255, 0.6);
      font-size: 0.8rem;
      line-height: 1.45;
    }

    .panel-error {
      margin: 0;
      padding: 0.5rem 0.75rem;
      border-radius: 0.75rem;
      color: #ffd4cc;
      background: rgba(220, 88, 88, 0.22);
      font-size: 0.77rem;
    }

    .spin {
      animation: kanta-ap-spin 0.9s linear infinite;
    }

    @keyframes kanta-ap-spin {
      to {
        transform: rotate(360deg);
      }
    }

    @media (max-width: 560px) {
      .results-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
  `,
})
export class ArtistPhotoPanel {
  readonly song = input.required<SongManifest>();
  readonly busyChange = output<boolean>();

  private readonly artistInfo = inject(ArtistInfoService);
  private readonly settingsService = inject(SettingsService);
  private readonly tasks = inject(SongEditorTasksService);

  readonly sources = PHOTO_SOURCES;
  readonly enabledSources = signal<Record<ArtistPhotoSourceId, boolean>>({
    deezer: true,
    audiodb: true,
    wikipedia: true,
  });

  private readonly forcedArtist = signal<string | null>(null);

  private readonly parsedSongArtists = computed<string[]>(() => {
    const raw = songArtist(this.song());
    return splitMetadataValues(raw, this.settingsService.artistDelimiters(), 'artist').filter(
      (name) => !isUnknownPlaceholder(name),
    );
  });

  readonly songArtists = computed<string[]>(() => {
    const base = this.parsedSongArtists();
    const forced = this.forcedArtist();
    if (!forced) return base;
    const forcedKey = canonicalArtistKey(forced);
    if (base.some((name) => canonicalArtistKey(name) === forcedKey)) return base;
    return [forced, ...base];
  });

  readonly selectedArtist = signal('');
  readonly queryName = signal('');
  readonly over = signal(false);
  readonly busy = computed(() => this.tasks.isArtistPhotoBusy(this.selectedArtist()));
  readonly searching = signal(false);
  readonly searched = signal(false);
  readonly candidates = signal<ArtistPhotoCandidate[]>([]);
  readonly applyingUrl = signal<string | null>(null);
  readonly error = signal('');

  readonly currentPhotoUrl = computed(() => {
    const artist = this.selectedArtist();
    if (!artist) return null;
    const raw = this.artistInfo.info(artist)?.photo_url ?? null;
    return raw ? sizedImageUrl(raw, 256) : null;
  });

  private syncedSongKey = '';

  constructor() {
    effect(() => {
      this.busyChange.emit(this.busy() || this.searching());
    });

    effect(() => {
      const current = this.song();
      const baseList = this.parsedSongArtists();
      const pendingTarget = pendingArtistPhotoTarget();
      const songChangedKey = `${current.artist}\u0000${current.album}\u0000${current.title}\u0000${baseList.join('|')}`;

      if (!pendingTarget && songChangedKey === this.syncedSongKey) return;
      this.syncedSongKey = songChangedKey;

      untracked(() => {
        let chosen = baseList[0] ?? '';

        if (pendingTarget) {
          const targetKey = canonicalArtistKey(pendingTarget);
          const matched = baseList.find((name) => canonicalArtistKey(name) === targetKey);
          if (matched) {
            chosen = matched;
            this.forcedArtist.set(null);
          } else {
            chosen = pendingTarget;
            this.forcedArtist.set(pendingTarget);
          }
          pendingArtistPhotoTarget.set(null);
        } else {
          this.forcedArtist.set(null);
        }

        this.selectedArtist.set(chosen);
        this.queryName.set(chosen);
        this.candidates.set([]);
        this.searched.set(false);
        this.error.set('');
        if (chosen) {
          this.artistInfo.request(chosen, current.artist);
        }
      });
    });
  }

  selectArtist(artist: string): void {
    if (this.selectedArtist() === artist) return;
    this.selectedArtist.set(artist);
    this.queryName.set(artist);
    this.candidates.set([]);
    this.searched.set(false);
    this.error.set('');
    this.artistInfo.request(artist, this.song().artist);
  }

  toggleSource(id: ArtistPhotoSourceId): void {
    this.enabledSources.update((cur) => {
      const next = { ...cur, [id]: !cur[id] };
      return Object.values(next).some(Boolean) ? next : cur;
    });
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    if (!this.busy()) this.over.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.over.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.over.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void this.uploadFile(file);
  }

  onPicked(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (file) void this.uploadFile(file);
  }

  async searchOnline(): Promise<void> {
    if (this.searching()) return;
    const q = this.queryName().trim() || this.selectedArtist().trim();
    if (!q) {
      this.error.set('Enter an artist name to search.');
      return;
    }

    const activeSources = PHOTO_SOURCES.filter((s) => this.enabledSources()[s.id]).map((s) => s.id);
    this.searching.set(true);
    this.error.set('');
    try {
      const { candidates } = await firstValueFrom(
        this.artistInfo.searchPhotos(q, activeSources, 12),
      );
      this.candidates.set(candidates ?? []);
      this.searched.set(true);
    } catch (err) {
      this.error.set(this.extractError(err, 'Artist photo search failed.'));
    } finally {
      this.searching.set(false);
    }
  }

  async applyCandidate(cand: ArtistPhotoCandidate): Promise<void> {
    const artist = this.selectedArtist();
    if (!artist || this.busy() || this.applyingUrl()) return;
    this.applyingUrl.set(cand.url);
    this.error.set('');
    try {
      await this.tasks.applyArtistPhotoUrl(artist, cand.url, cand.source);
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not apply selected artist photo.'));
    } finally {
      this.applyingUrl.set(null);
    }
  }

  async removePhoto(): Promise<void> {
    const artist = this.selectedArtist();
    if (!artist || this.busy()) return;
    this.error.set('');
    try {
      await this.tasks.deleteArtistPhoto(artist);
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not remove artist photo.'));
    }
  }

  private async uploadFile(file: File): Promise<void> {
    const artist = this.selectedArtist();
    if (!artist || this.busy()) return;
    if (!file.type.startsWith('image/')) {
      this.error.set('Choose a valid image file (JPG, PNG, or WebP).');
      return;
    }
    if (file.size > MAX_ARTIST_PHOTO_BYTES) {
      this.error.set('Artist photo must be 15 MB or smaller.');
      return;
    }

    this.error.set('');
    try {
      await this.tasks.uploadArtistPhotoFile(artist, file);
    } catch (err) {
      this.error.set(this.extractError(err, 'Could not upload artist photo.'));
    }
  }

  private extractError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      return err.error?.detail || err.message || fallback;
    }
    return err instanceof Error ? err.message : fallback;
  }
}