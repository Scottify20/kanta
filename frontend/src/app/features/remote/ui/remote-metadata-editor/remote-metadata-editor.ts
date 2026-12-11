import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  LucideCheck,
  LucideEye,
  LucideLanguages,
  LucideMusic,
  LucideRefreshCw,
  LucideSearch,
  LucideSparkles,
  LucideTag,
  LucideX,
} from '@lucide/angular';

import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';
import { extractPlainLyricsLines } from '../../data-access/remote-voice-fit.util';
import {
  RemoteLyricsCandidate,
  RemoteMetadataCandidate,
  RemoteSongItem,
  RemoteSongMetadataPatch,
} from '../../data-access/remote.models';

type EditorTab = 'metadata' | 'lyrics';
type LyricsSearchMode = 'auto' | 'ttml' | 'lrc';

type LookupFieldKey =
  | 'title'
  | 'artist'
  | 'album'
  | 'year'
  | 'genre'
  | 'track_number'
  | 'cover';

const LOOKUP_FIELD_OPTIONS: readonly { key: LookupFieldKey; label: string }[] = [
  { key: 'title', label: 'Title' },
  { key: 'artist', label: 'Artist' },
  { key: 'album', label: 'Album' },
  { key: 'year', label: 'Year' },
  { key: 'genre', label: 'Genre' },
  { key: 'track_number', label: 'Track #' },
  { key: 'cover', label: 'Cover' },
];

@Component({
  selector: 'app-remote-metadata-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    LucideCheck,
    LucideEye,
    LucideLanguages,
    LucideMusic,
    LucideRefreshCw,
    LucideSearch,
    LucideSparkles,
    LucideTag,
    LucideX,
  ],
  template: `
    @if (api.metadataEditorSong(); as song) {
      <div
        class="sheet-backdrop"
        animate.enter="rsheet-enter"
        animate.leave="rsheet-leave"
        role="presentation"
        (click)="close()"
      >
        <section
          class="sheet-surface"
          role="dialog"
          aria-modal="true"
          aria-labelledby="meta-editor-title"
          (click)="$event.stopPropagation()"
        >
          <div class="sheet-handle" aria-hidden="true"></div>

          <header class="sheet-head">
            <div class="head-copy">
              <span class="eyebrow">Song Editor</span>
              <h2 id="meta-editor-title">{{ song.display_title }}</h2>
            </div>
            <button
              type="button"
              class="close-btn"
              aria-label="Close metadata editor"
              (click)="close()"
            >
              <svg lucideX [size]="18" aria-hidden="true"></svg>
            </button>
          </header>

          <!-- Segmented Editor Tabs -->
          <div class="seg-tabs" role="tablist" aria-label="Editor sections">
            <button
              type="button"
              role="tab"
              class="seg-tab"
              [class.is-active]="tab() === 'metadata'"
              [attr.aria-selected]="tab() === 'metadata'"
              (click)="tab.set('metadata')"
            >
              <svg lucideTag [size]="14" aria-hidden="true"></svg>
              <span>Metadata</span>
            </button>
            <button
              type="button"
              role="tab"
              class="seg-tab"
              [class.is-active]="tab() === 'lyrics'"
              [attr.aria-selected]="tab() === 'lyrics'"
              (click)="tab.set('lyrics')"
            >
              <svg lucideLanguages [size]="14" aria-hidden="true"></svg>
              <span>Lyrics &amp; Sync</span>
            </button>
          </div>

          @if (tab() === 'metadata') {
            <form class="sheet-body" (submit)="save($event)">
              <!-- Cover Preview Row -->
              <div class="cover-preview-card">
                <div class="preview-art">
                  @if (previewCoverSrc(); as cov) {
                    <img [src]="cov" alt="" />
                  } @else {
                    <svg lucideMusic [size]="24" aria-hidden="true"></svg>
                  }
                </div>
                <div class="preview-copy">
                  <strong>{{ selectedPreviewUrl() ? 'New cover selected' : 'Current artwork' }}</strong>
                  <small>
                    {{
                      selectedPreviewUrl()
                        ? 'Will replace song cover on save'
                        : 'Search online below to fetch or update cover art'
                    }}
                  </small>
                </div>
                @if (selectedCoverUrl()) {
                  <button
                    type="button"
                    class="clear-cover-btn"
                    aria-label="Discard selected cover"
                    (click)="clearSelectedCover()"
                  >
                    <svg lucideX [size]="14" aria-hidden="true"></svg>
                  </button>
                }
              </div>

              <!-- Online Lookup + Granular Field Selection -->
              <div class="lookup-block">
                <button
                  type="button"
                  class="lookup-btn"
                  [disabled]="searchingMeta()"
                  (click)="searchOnline(song)"
                >
                  <svg lucideSearch [size]="15" aria-hidden="true"></svg>
                  <span>{{ searchingMeta() ? 'Searching online…' : 'Search online metadata & covers' }}</span>
                </button>

                <div class="field-toggle-wrap">
                  <span class="mini-label">Apply from match:</span>
                  <div class="field-toggle-row">
                    @for (f of lookupFieldOptions; track f.key) {
                      <button
                        type="button"
                        class="mini-field-chip"
                        [class.is-active]="enabledFields().has(f.key)"
                        (click)="toggleLookupField(f.key)"
                      >
                        {{ f.label }}
                      </button>
                    }
                  </div>
                </div>

                @if (candidates().length > 0) {
                  <div class="cand-list">
                    @for (c of candidates(); track $index) {
                      <button type="button" class="cand-row" (click)="applyCandidate(c)">
                        <span class="cand-cover">
                          @if (candidateThumbSrc(c); as thumb) {
                            <img [src]="thumb" alt="" loading="lazy" />
                          } @else {
                            <svg lucideMusic [size]="16" aria-hidden="true"></svg>
                          }
                        </span>
                        <span class="cand-meta">
                          <strong>{{ c.title }}</strong>
                          <small>
                            {{ c.artist }}@if (c.album) { · {{ c.album }} }@if (c.year) { ({{ c.year }}) }
                          </small>
                        </span>
                        <span class="cand-source">{{ c.source }}</span>
                      </button>
                    }
                  </div>
                }
              </div>

              <div class="field-grid">
                <label class="field">
                  <span>Title</span>
                  <input
                    type="text"
                    maxlength="200"
                    required
                    [value]="title()"
                    (input)="title.set($any($event.target).value)"
                  />
                </label>

                <label class="field">
                  <span>Artist</span>
                  <input
                    type="text"
                    maxlength="200"
                    required
                    [value]="artist()"
                    (input)="artist.set($any($event.target).value)"
                  />
                </label>

                <label class="field">
                  <span>Album</span>
                  <input
                    type="text"
                    maxlength="200"
                    required
                    [value]="album()"
                    (input)="album.set($any($event.target).value)"
                  />
                </label>

                <label class="field">
                  <span>Album artist</span>
                  <input
                    type="text"
                    maxlength="200"
                    placeholder="Optional"
                    [value]="albumArtist()"
                    (input)="albumArtist.set($any($event.target).value)"
                  />
                </label>

                <div class="two-col">
                  <label class="field">
                    <span>Year</span>
                    <input
                      type="number"
                      min="1900"
                      max="2100"
                      placeholder="YYYY"
                      [value]="year()"
                      (input)="year.set($any($event.target).value)"
                    />
                  </label>

                  <label class="field">
                    <span>Track #</span>
                    <input
                      type="number"
                      min="0"
                      max="999"
                      placeholder="Optional"
                      [value]="trackNumber()"
                      (input)="trackNumber.set($any($event.target).value)"
                    />
                  </label>
                </div>

                <div class="two-col">
                  <label class="field">
                    <span>Genre</span>
                    <input
                      type="text"
                      maxlength="100"
                      placeholder="Pop, Rock…"
                      [value]="genre()"
                      (input)="genre.set($any($event.target).value)"
                    />
                  </label>

                  <label class="field">
                    <span>Language</span>
                    <input
                      type="text"
                      maxlength="48"
                      placeholder="en, ja, es…"
                      [value]="language()"
                      (input)="language.set($any($event.target).value)"
                    />
                  </label>
                </div>

                <div class="two-col">
                  <label class="field">
                    <span>Musical key</span>
                    <input
                      type="text"
                      maxlength="24"
                      placeholder="e.g. C# min"
                      [value]="musicalKey()"
                      (input)="musicalKey.set($any($event.target).value)"
                    />
                  </label>

                  <label class="field">
                    <span>BPM</span>
                    <input
                      type="number"
                      min="0"
                      max="360"
                      step="0.5"
                      placeholder="Optional"
                      [value]="bpm()"
                      (input)="bpm.set($any($event.target).value)"
                    />
                  </label>
                </div>
              </div>

              <button
                type="submit"
                class="save-btn"
                [disabled]="saving() || !title().trim() || !artist().trim() || !album().trim()"
              >
                <svg lucideCheck [size]="18" aria-hidden="true"></svg>
                <span>{{ saving() ? 'Saving metadata…' : 'Save metadata' }}</span>
              </button>
            </form>
          } @else {
            <div class="sheet-body">
              <div class="status-strip">
                <span class="status-pill" [class.is-good]="song.lyrics_level === 'word'">
                  {{ lyricsStatusLabel(song.lyrics_level) }}
                </span>
                @if (song.has_midi_karaoke) {
                  <span class="status-pill is-midi">MIDI / KAR</span>
                }
              </div>

              <!-- Quick Timing Sync Actions -->
              <div class="sync-action-grid">
                <button
                  type="button"
                  class="sync-btn"
                  [disabled]="syncingAction() !== null"
                  (click)="runAutoSync(song)"
                >
                  <svg lucideSparkles [size]="16" aria-hidden="true"></svg>
                  <span>{{ syncingAction() === 'auto' ? 'Auto-syncing…' : 'Auto-sync to vocals' }}</span>
                </button>

                @if (song.has_midi_karaoke) {
                  <button
                    type="button"
                    class="sync-btn is-midi"
                    [disabled]="syncingAction() !== null"
                    (click)="runMidiReconcile(song)"
                  >
                    <svg lucideRefreshCw [size]="16" aria-hidden="true"></svg>
                    <span>{{ syncingAction() === 'midi' ? 'Syncing MIDI…' : 'Sync MIDI lyrics' }}</span>
                  </button>
                }
              </div>

              <!-- Granular Fetch Lyrics Controls -->
              <div class="lookup-block">
                <span class="mini-label">Fetch lyrics from providers</span>
                <div class="mode-pills" role="radiogroup" aria-label="Lyrics format">
                  <button
                    type="button"
                    role="radio"
                    class="mode-chip"
                    [class.is-active]="lyricsMode() === 'auto'"
                    [attr.aria-checked]="lyricsMode() === 'auto'"
                    (click)="lyricsMode.set('auto')"
                  >
                    Best match
                  </button>
                  <button
                    type="button"
                    role="radio"
                    class="mode-chip"
                    [class.is-active]="lyricsMode() === 'ttml'"
                    [attr.aria-checked]="lyricsMode() === 'ttml'"
                    (click)="lyricsMode.set('ttml')"
                  >
                    Word · TTML
                  </button>
                  <button
                    type="button"
                    role="radio"
                    class="mode-chip"
                    [class.is-active]="lyricsMode() === 'lrc'"
                    [attr.aria-checked]="lyricsMode() === 'lrc'"
                    (click)="lyricsMode.set('lrc')"
                  >
                    Line · LRC
                  </button>
                </div>

                <button
                  type="button"
                  class="lookup-btn"
                  [disabled]="searchingLyrics()"
                  (click)="searchLyrics(song)"
                >
                  <svg lucideSearch [size]="15" aria-hidden="true"></svg>
                  <span>{{ searchingLyrics() ? 'Searching lyrics…' : 'Search lyrics candidates' }}</span>
                </button>

                @if (lyricsCandidates().length > 0) {
                  <div class="lyrics-cand-list">
                    @for (cand of lyricsCandidates(); track $index) {
                      @let isWord = cand.level === 'word' || cand.sync_level === 'word' || cand.format === 'ttml';
                      @let linesCount = lyricsCandidateLineCount(cand);
                      @let snippet = lyricsCandidateSnippet(cand);
                      <div class="lyrics-cand-card">
                        <div class="lyr-cand-head">
                          <span class="lyr-provider">{{ cand.provider }}</span>
                          <span class="lyr-badge" [class.is-word]="isWord">
                            {{ isWord ? 'Word · TTML' : 'Line · LRC' }}
                          </span>
                          @if (cand.is_duet) {
                            <span class="lyr-badge is-duet">Duet</span>
                          }
                          <span class="lyr-meta-right tabular">
                            @if (cand.score != null && Number.isFinite(cand.score)) {
                              {{ Math.round(cand.score) }}%
                            } @else if ($index === 0) {
                              Best match
                            } @else if (linesCount > 0) {
                              {{ linesCount }} lines
                            }
                          </span>
                        </div>
                        @if (snippet) {
                          <p class="lyr-preview">{{ snippet }}</p>
                        }
                        <div class="lyr-action-row">
                          <button
                            type="button"
                            class="preview-lyr-btn"
                            (click)="openLyricsPreview(cand, $index)"
                          >
                            <svg lucideEye [size]="15" aria-hidden="true"></svg>
                            <span>Preview</span>
                          </button>
                          <button
                            type="button"
                            class="apply-lyr-btn"
                            [disabled]="applyingLyricsIdx() !== null"
                            (click)="applyLyricsCandidate(song, cand, $index)"
                          >
                            <svg lucideCheck [size]="15" aria-hidden="true"></svg>
                            <span>
                              {{ applyingLyricsIdx() === $index ? 'Applying…' : 'Apply lyrics' }}
                            </span>
                          </button>
                        </div>
                      </div>
                    }
                  </div>
                }
              </div>
            </div>
          }
        </section>
      </div>

      @if (previewingLyrics(); as prev) {
        <div
          class="sheet-backdrop is-preview"
          animate.enter="rsheet-enter"
          animate.leave="rsheet-leave"
          role="presentation"
          (click)="closeLyricsPreview()"
        >
          <section
            class="sheet-surface is-preview"
            role="dialog"
            aria-modal="true"
            aria-label="Lyrics preview"
            (click)="$event.stopPropagation()"
          >
            <div class="sheet-handle" aria-hidden="true"></div>
            <header class="sheet-head">
              <div class="head-copy">
                <span class="eyebrow">
                  {{ prev.cand.provider }} ·
                  {{ prev.cand.format === 'ttml' ? 'TTML Word-sync' : 'LRC Line-sync' }}
                </span>
                <h2>{{ song.display_title }}</h2>
              </div>
              <button
                type="button"
                class="close-btn"
                aria-label="Close lyrics preview"
                (click)="closeLyricsPreview()"
              >
                <svg lucideX [size]="18" aria-hidden="true"></svg>
              </button>
            </header>

            <div class="preview-scroll">
              @if (prev.lines.length > 0) {
                @for (line of prev.lines; track $index) {
                  <p class="preview-line">{{ line }}</p>
                }
              } @else {
                <p class="preview-empty">No readable lyric lines in this candidate.</p>
              }
            </div>

            <footer class="preview-foot">
              <button
                type="button"
                class="save-btn"
                [disabled]="applyingLyricsIdx() !== null"
                (click)="applyFromPreview(song)"
              >
                <svg lucideCheck [size]="17" aria-hidden="true"></svg>
                <span>
                  {{ applyingLyricsIdx() === prev.index ? 'Applying…' : 'Apply these lyrics' }}
                </span>
              </button>
            </footer>
          </section>
        </div>
      }
    }
  `,
  styles: `
    .sheet-backdrop {
      position: fixed;
      inset: 0;
      z-index: 100;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      padding: 0.75rem 0.75rem calc(0.75rem + var(--remote-safe-bottom));
      box-sizing: border-box;
      background: rgba(5, 8, 12, 0.76);
    }

    @media (min-width: 560px) {
      .sheet-backdrop {
        align-items: center;
      }
    }

    .sheet-surface {
      width: min(30rem, 100%);
      max-height: min(90dvh, 52rem);
      display: flex;
      flex-direction: column;
      border-radius: 1.5rem;
      overflow: hidden;
      background: var(--remote-chrome);
      backdrop-filter: var(--remote-chrome-blur);
      -webkit-backdrop-filter: var(--remote-chrome-blur);
      box-shadow: var(--liquid-glass-sheen), 0 24px 58px rgba(0, 0, 0, 0.56);
    }

    .sheet-handle {
      width: 2.5rem;
      height: 0.24rem;
      margin: 0.58rem auto 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.24);
      flex-shrink: 0;
    }

    .sheet-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.8rem 1.15rem 0.55rem;
      flex-shrink: 0;
    }

    .eyebrow {
      font-size: 0.68rem;
      font-weight: 750;
      letter-spacing: 0.07em;
      text-transform: uppercase;
      color: #dfd6ff;
    }

    .head-copy {
      min-width: 0;

      h2 {
        margin: 0.14rem 0 0;
        font-size: 1.06rem;
        font-weight: 700;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .close-btn {
      display: grid;
      place-items: center;
      width: 2.75rem;
      height: 2.75rem;
      flex-shrink: 0;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.09);
      color: #fff;
      cursor: pointer;
    }

    .seg-tabs {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.32rem;
      margin: 0 1.15rem 0.6rem;
      padding: 0.24rem;
      border-radius: 0.95rem;
      background: rgba(255, 255, 255, 0.07);
      flex-shrink: 0;
    }

    .seg-tab {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.4rem;
      min-height: 2.5rem;
      border: 0;
      border-radius: 0.75rem;
      background: transparent;
      color: rgba(255, 255, 255, 0.68);
      font: inherit;
      font-size: 0.82rem;
      font-weight: 650;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .sheet-body {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 0.9rem;
      padding: 0.2rem 1.15rem 1.35rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      touch-action: pan-y;

      > * {
        flex: 0 0 auto;
      }
    }

    .cover-preview-card {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 0.55rem 0.65rem;
      border-radius: 0.95rem;
      background: rgba(255, 255, 255, 0.055);
    }

    .preview-art {
      width: 3.35rem;
      height: 3.35rem;
      border-radius: 0.7rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.08);
      display: grid;
      place-items: center;
      flex-shrink: 0;
      color: rgba(255, 255, 255, 0.45);

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
    }

    .preview-copy {
      flex: 1 1 auto;
      min-width: 0;
      display: grid;
      gap: 0.1rem;

      strong {
        font-size: 0.84rem;
        font-weight: 660;
      }

      small {
        font-size: 0.74rem;
        color: rgba(255, 255, 255, 0.58);
      }
    }

    .clear-cover-btn {
      display: grid;
      place-items: center;
      width: 2.25rem;
      height: 2.25rem;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.12);
      color: #fff;
      cursor: pointer;
    }

    .lookup-block {
      display: grid;
      gap: 0.58rem;
    }

    .lookup-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.48rem;
      min-height: 2.85rem;
      border: 0;
      border-radius: 0.9rem;
      background: rgba(182, 168, 230, 0.16);
      box-shadow: inset 0 1px 0 rgba(223, 214, 255, 0.26);
      color: #e7e0ff;
      font: inherit;
      font-size: 0.84rem;
      font-weight: 640;
      cursor: pointer;

      &:disabled {
        opacity: 0.55;
      }
    }

    .field-toggle-wrap {
      display: grid;
      gap: 0.35rem;
    }

    .mini-label {
      font-size: 0.7rem;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: rgba(255, 255, 255, 0.52);
    }

    .field-toggle-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
    }

    .mini-field-chip {
      min-height: 2.15rem;
      padding: 0 0.65rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.66);
      font: inherit;
      font-size: 0.74rem;
      font-weight: 620;
      cursor: pointer;

      &.is-active {
        background: rgba(111, 211, 227, 0.2);
        box-shadow: inset 0 0 0 1px rgba(111, 211, 227, 0.42);
        color: #c2f4fc;
      }
    }

    .cand-list {
      display: grid;
      gap: 0.4rem;
      max-height: 13.5rem;
      overflow-y: auto;
      padding-right: 0.15rem;
    }

    .cand-row {
      display: flex;
      align-items: center;
      gap: 0.65rem;
      padding: 0.48rem 0.6rem;
      border: 0;
      border-radius: 0.85rem;
      background: rgba(255, 255, 255, 0.065);
      color: #fff;
      font: inherit;
      text-align: left;
      cursor: pointer;
    }

    .cand-cover {
      width: 2.65rem;
      height: 2.65rem;
      border-radius: 0.52rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.08);
      display: grid;
      place-items: center;
      flex-shrink: 0;

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
    }

    .cand-meta {
      flex: 1 1 auto;
      min-width: 0;
      display: grid;
      gap: 0.1rem;

      strong {
        font-size: 0.84rem;
        font-weight: 640;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      small {
        font-size: 0.74rem;
        color: rgba(255, 255, 255, 0.56);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .cand-source {
      padding: 0.14rem 0.48rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      font-size: 0.68rem;
      font-weight: 660;
      text-transform: uppercase;
      color: rgba(255, 255, 255, 0.78);
      flex-shrink: 0;
    }

    .field-grid {
      display: grid;
      gap: 0.68rem;
    }

    .two-col {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.6rem;
    }

    .field {
      display: grid;
      gap: 0.3rem;

      span {
        font-size: 0.72rem;
        font-weight: 680;
        letter-spacing: 0.03em;
        text-transform: uppercase;
        color: rgba(255, 255, 255, 0.56);
      }

      input {
        width: 100%;
        min-height: 2.85rem;
        padding: 0 0.85rem;
        box-sizing: border-box;
        border: 0;
        border-radius: 0.85rem;
        background: rgba(10, 14, 20, 0.58);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12);
        color: #fff;
        font-family: inherit;
        font-size: 16px;
      }
    }

    .save-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      min-height: 3.15rem;
      border: 0;
      border-radius: 99rem;
      background: var(--liquid-glass-cta);
      box-shadow: var(--liquid-glass-cta-sheen);
      color: #fff;
      font: inherit;
      font-size: 0.92rem;
      font-weight: 680;
      cursor: pointer;

      &:disabled {
        opacity: 0.45;
      }
    }

    .status-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 0.45rem;
    }

    .status-pill {
      padding: 0.24rem 0.65rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.09);
      font-size: 0.76rem;
      font-weight: 640;
      color: rgba(255, 255, 255, 0.84);

      &.is-good {
        background: rgba(113, 207, 169, 0.18);
        color: #b7f7dc;
      }

      &.is-midi {
        background: rgba(245, 194, 107, 0.18);
        color: #fde68a;
      }
    }

    .sync-action-grid {
      display: grid;
      gap: 0.5rem;
    }

    .sync-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.48rem;
      min-height: 3rem;
      border: 0;
      border-radius: 0.95rem;
      background: rgba(111, 211, 227, 0.16);
      box-shadow: inset 0 1px 0 rgba(111, 211, 227, 0.28);
      color: #bff4fc;
      font: inherit;
      font-size: 0.86rem;
      font-weight: 640;
      cursor: pointer;

      &.is-midi {
        background: rgba(245, 194, 107, 0.16);
        box-shadow: inset 0 1px 0 rgba(253, 230, 138, 0.28);
        color: #fde68a;
      }

      &:disabled {
        opacity: 0.5;
      }
    }

    .mode-pills {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 0.4rem;
    }

    .mode-chip {
      min-height: 2.55rem;
      border: 0;
      border-radius: 0.82rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.76);
      font: inherit;
      font-size: 0.78rem;
      font-weight: 620;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .lyrics-cand-list {
      display: grid;
      gap: 0.55rem;
    }

    .lyrics-cand-card {
      display: grid;
      gap: 0.48rem;
      padding: 0.72rem 0.8rem;
      border-radius: 0.95rem;
      background: rgba(255, 255, 255, 0.06);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
    }

    .lyr-cand-head {
      display: flex;
      align-items: center;
      gap: 0.45rem;
    }

    .lyr-provider {
      font-size: 0.82rem;
      font-weight: 700;
      color: #fff;
    }

    .lyr-badge {
      padding: 0.12rem 0.48rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.12);
      font-size: 0.68rem;
      font-weight: 650;
      color: rgba(255, 255, 255, 0.84);

      &.is-word {
        background: rgba(113, 207, 169, 0.2);
        color: #b7f7dc;
      }

      &.is-duet {
        background: rgba(182, 168, 230, 0.22);
        color: #e2dbff;
      }
    }

    .lyr-meta-right {
      margin-left: auto;
      font-size: 0.72rem;
      font-weight: 680;
      color: rgba(255, 255, 255, 0.64);
    }

    .lyr-preview {
      margin: 0;
      font-size: 0.78rem;
      line-height: 1.44;
      color: rgba(255, 255, 255, 0.72);
      white-space: pre-line;
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    .lyr-action-row {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 0.45rem;
    }

    .preview-lyr-btn,
    .apply-lyr-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.38rem;
      min-height: 2.65rem;
      border: 0;
      border-radius: 0.82rem;
      font: inherit;
      font-size: 0.82rem;
      font-weight: 660;
      cursor: pointer;

      &:disabled {
        opacity: 0.5;
      }
    }

    .preview-lyr-btn {
      padding: 0 0.85rem;
      background: rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.9);
    }

    .apply-lyr-btn {
      background: rgba(111, 211, 227, 0.18);
      color: #bff4fc;
    }

    .sheet-backdrop.is-preview {
      z-index: 120;
    }

    .preview-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      padding: 0.35rem 1.15rem 1rem;
      display: flex;
      flex-direction: column;
      gap: 0.48rem;
    }

    .preview-line {
      margin: 0;
      font-size: 0.92rem;
      line-height: 1.48;
      color: rgba(255, 255, 255, 0.9);
    }

    .preview-empty {
      margin: 1rem 0;
      font-size: 0.86rem;
      color: rgba(255, 255, 255, 0.55);
      text-align: center;
    }

    .preview-foot {
      padding: 0.75rem 1.15rem 1.1rem;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      flex-shrink: 0;
    }
  `,
})
export class RemoteMetadataEditor {
  readonly api = inject(RemoteApiService);
  private readonly scrollLock = inject(RemoteSheetLockService);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly Math = Math;
  protected readonly Number = Number;

  readonly lookupFieldOptions = LOOKUP_FIELD_OPTIONS;

  readonly tab = signal<EditorTab>('metadata');
  readonly title = signal('');
  readonly artist = signal('');
  readonly album = signal('');
  readonly albumArtist = signal('');
  readonly year = signal('');
  readonly trackNumber = signal('');
  readonly genre = signal('');
  readonly language = signal('');
  readonly musicalKey = signal('');
  readonly bpm = signal('');
  readonly selectedCoverUrl = signal<string | null>(null);
  readonly selectedPreviewUrl = signal<string | null>(null);

  readonly enabledFields = signal<ReadonlySet<LookupFieldKey>>(
    new Set(['title', 'artist', 'album', 'year', 'genre', 'track_number', 'cover']),
  );

  readonly searchingMeta = signal(false);
  readonly saving = signal(false);
  readonly candidates = signal<RemoteMetadataCandidate[]>([]);

  readonly lyricsMode = signal<LyricsSearchMode>('auto');
  readonly searchingLyrics = signal(false);
  readonly applyingLyricsIdx = signal<number | null>(null);
  readonly syncingAction = signal<'auto' | 'midi' | null>(null);
  readonly lyricsCandidates = signal<RemoteLyricsCandidate[]>([]);
  readonly previewingLyrics = signal<{
    cand: RemoteLyricsCandidate;
    index: number;
    lines: string[];
  } | null>(null);

  readonly previewCoverSrc = computed(() => {
    const selPrev = this.selectedPreviewUrl();
    if (selPrev) return this.api.coverSrc(selPrev);
    const cur = this.api.metadataEditorSong()?.cover_url ?? null;
    return this.api.coverSrc(cur);
  });

  private releaseLock: (() => void) | null = null;

  constructor() {
    effect(() => {
      const song = this.api.metadataEditorSong();
      const initialTab = this.api.metadataEditorInitialTab();
      untracked(() => {
        if (song) {
          if (!this.releaseLock) this.releaseLock = this.scrollLock.acquire();
          this.tab.set(initialTab);
          this.title.set(song.display_title || song.title || '');
          this.artist.set(song.display_artist || song.artist || '');
          this.album.set(song.display_album || song.album || '');
          this.albumArtist.set(song.album_artist ?? '');
          this.year.set(song.year ? String(song.year) : '');
          this.trackNumber.set(song.track_number != null ? String(song.track_number) : '');
          this.genre.set(song.genre ?? '');
          this.language.set(song.language ?? '');
          this.musicalKey.set(song.musical_key ?? '');
          this.bpm.set(song.bpm != null ? String(song.bpm) : '');
          this.selectedCoverUrl.set(null);
          this.selectedPreviewUrl.set(null);
          this.candidates.set([]);
          this.lyricsCandidates.set([]);
          this.applyingLyricsIdx.set(null);
          this.syncingAction.set(null);
        } else if (this.releaseLock) {
          this.releaseLock();
          this.releaseLock = null;
        }
      });
    });

    this.destroyRef.onDestroy(() => {
      this.releaseLock?.();
      this.releaseLock = null;
    });
  }

  close(): void {
    this.previewingLyrics.set(null);
    this.api.closeMetadataEditor();
  }

  lyricsCandidateLines(cand: RemoteLyricsCandidate): string[] {
    return extractPlainLyricsLines(cand.content, cand.format);
  }

  lyricsCandidateLineCount(cand: RemoteLyricsCandidate): number {
    if (typeof cand.line_count === 'number' && Number.isFinite(cand.line_count)) {
      return cand.line_count;
    }
    return this.lyricsCandidateLines(cand).length;
  }

  lyricsCandidateSnippet(cand: RemoteLyricsCandidate): string {
    if (cand.preview && cand.preview.trim()) return cand.preview.trim();
    return this.lyricsCandidateLines(cand).slice(0, 3).join('\n');
  }

  openLyricsPreview(cand: RemoteLyricsCandidate, index: number): void {
    const lines = this.lyricsCandidateLines(cand);
    this.previewingLyrics.set({ cand, index, lines });
  }

  closeLyricsPreview(): void {
    this.previewingLyrics.set(null);
  }

  async applyFromPreview(song: RemoteSongItem): Promise<void> {
    const prev = this.previewingLyrics();
    if (!prev) return;
    this.previewingLyrics.set(null);
    await this.applyLyricsCandidate(song, prev.cand, prev.index);
  }

  lyricsStatusLabel(level: string | null | undefined): string {
    if (level === 'word') return 'Word-synced lyrics';
    if (level === 'line') return 'Line-synced lyrics';
    return 'No synced lyrics';
  }

  candidateThumbSrc(cand: RemoteMetadataCandidate): string | null {
    return this.api.coverSrc(cand.preview_url ?? null);
  }

  toggleLookupField(key: LookupFieldKey): void {
    this.enabledFields.update((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  clearSelectedCover(): void {
    this.selectedCoverUrl.set(null);
    this.selectedPreviewUrl.set(null);
  }

  async searchOnline(song: RemoteSongItem): Promise<void> {
    if (this.searchingMeta()) return;
    this.searchingMeta.set(true);
    try {
      const list = await this.api.searchSongMetadata(song);
      this.candidates.set(list);
      if (list.length === 0) {
        this.api.showToast('No online metadata matches found.', 'info');
      }
    } catch {
      this.api.showToast('Online metadata lookup failed.', 'error');
    } finally {
      this.searchingMeta.set(false);
    }
  }

  applyCandidate(cand: RemoteMetadataCandidate): void {
    const enabled = this.enabledFields();
    if (enabled.has('title') && cand.title) this.title.set(cand.title);
    if (enabled.has('artist') && cand.artist) this.artist.set(cand.artist);
    if (enabled.has('album') && cand.album) {
      this.album.set(cand.album);
      if (cand.album_artist) this.albumArtist.set(cand.album_artist);
    }
    if (enabled.has('year') && cand.year) this.year.set(String(cand.year));
    if (enabled.has('track_number') && cand.track_number != null) {
      this.trackNumber.set(String(cand.track_number));
    }
    if (enabled.has('genre') && cand.genre) this.genre.set(cand.genre);
    if (cand.language) this.language.set(cand.language);
    if (enabled.has('cover') && cand.cover_url) {
      this.selectedCoverUrl.set(cand.cover_url);
      this.selectedPreviewUrl.set(cand.preview_url ?? null);
    }
    this.candidates.set([]);
  }

  async save(event: Event): Promise<void> {
    event.preventDefault();
    const target = this.api.metadataEditorSong();
    if (!target || this.saving()) return;

    const patch: RemoteSongMetadataPatch = {
      title: this.title().trim(),
      artist: this.artist().trim(),
      album: this.album().trim(),
      album_artist: this.albumArtist().trim(),
      genre: this.genre().trim(),
      language: this.language().trim(),
      musical_key: this.musicalKey().trim(),
    };

    const y = Number(this.year().trim());
    if (this.year().trim() && Number.isFinite(y)) patch.year = Math.round(y);
    else patch.year = null;

    const tn = Number(this.trackNumber().trim());
    if (this.trackNumber().trim() && Number.isFinite(tn)) patch.track_number = Math.round(tn);
    else patch.track_number = null;

    const b = Number(this.bpm().trim());
    if (this.bpm().trim() && Number.isFinite(b)) patch.bpm = b;
    else patch.bpm = null;

    if (this.selectedCoverUrl()) {
      patch.cover_url = this.selectedCoverUrl();
    }

    this.saving.set(true);
    const updated = await this.api.updateSongMetadata(target, patch);
    this.saving.set(false);
    if (updated) {
      this.api.closeMetadataEditor();
    }
  }

  async searchLyrics(song: RemoteSongItem): Promise<void> {
    if (this.searchingLyrics()) return;
    this.searchingLyrics.set(true);
    try {
      const list = await this.api.searchSongLyrics(song, this.lyricsMode());
      this.lyricsCandidates.set(list);
      if (list.length === 0) {
        this.api.showToast('No matching synced lyrics found.', 'info');
      }
    } catch {
      this.api.showToast('Lyrics search failed.', 'error');
    } finally {
      this.searchingLyrics.set(false);
    }
  }

  async applyLyricsCandidate(
    song: RemoteSongItem,
    cand: RemoteLyricsCandidate,
    index: number,
  ): Promise<void> {
    if (this.applyingLyricsIdx() !== null) return;
    this.applyingLyricsIdx.set(index);
    const updated = await this.api.applySongLyrics(song, cand.format, cand.content);
    this.applyingLyricsIdx.set(null);
    if (updated) {
      this.api.metadataEditorSong.set(updated);
      this.lyricsCandidates.set([]);
    }
  }

  async runAutoSync(song: RemoteSongItem): Promise<void> {
    if (this.syncingAction() !== null) return;
    this.syncingAction.set('auto');
    const res = await this.api.autoSyncSongLyrics(song);
    this.syncingAction.set(null);
    if (res?.song) {
      this.api.metadataEditorSong.set(res.song);
    }
  }

  async runMidiReconcile(song: RemoteSongItem): Promise<void> {
    if (this.syncingAction() !== null) return;
    this.syncingAction.set('midi');
    const res = await this.api.reconcileSongMidiLyrics(song);
    this.syncingAction.set(null);
    if (res?.song) {
      this.api.metadataEditorSong.set(res.song);
    }
  }
}
