import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Overlay } from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import { firstValueFrom } from 'rxjs';

import { EntryAction, EntryKind } from '../../shared/ui/entry-menu/entry-menu';
import { ConfirmDialog } from '../../shared/ui/confirm-dialog/confirm-dialog';
import { genreKey } from './catalog.models';
import { CatalogToolsService } from './catalog-tools.service';
import { CatalogService, canonicalAlbumKey, songCover, songKey } from './catalog.service';
import { PlaybackActions, isPlayable } from '../playback/playback-actions.service';
import { PlaylistsService } from '../api/playlists.service';
import { ToastService } from '../shell/toast.service';
import { SettingsService } from '../api/settings.service';
import {
  SongManifest,
  SongTarget,
  SongsService,
  hasVocalStem,
  songArtist,
  songTitle,
} from '../api/songs.service';
import { canonicalArtistKey, splitMetadataValues } from '../../shared/util/metadata-delimiters';

export interface ActionTarget {
  kind: EntryKind;
  title: string;
  songs: SongManifest[];
  playlistId?: string;
}

const TARGETED_METADATA_FIELDS: readonly string[] = [
  'cover',
  'artist',
  'album',
  'album_artist',
  'genre',
  'year',
  'track_number',
  'disc_number',
];

@Injectable({ providedIn: 'root' })
export class EntryActionsService {
  private readonly playback = inject(PlaybackActions);
  private readonly songsService = inject(SongsService);
  private readonly library = inject(CatalogService);
  private readonly libraryTools = inject(CatalogToolsService);
  private readonly playlists = inject(PlaylistsService);
  private readonly settings = inject(SettingsService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly overlay = inject(Overlay);

  readonly editingSongs = signal<SongManifest[]>([]);
  readonly editingSong = computed(() => this.editingSongs()[0] ?? null);
  private activeAnchor: HTMLElement | MouseEvent | null = null;

  setAnchor(anchor: HTMLElement | MouseEvent | null): void {
    this.activeAnchor = anchor;
  }

  openEditor(songs: readonly SongManifest[]): void {
    const seen = new Set<string>();
    const unique: SongManifest[] = [];
    for (const song of songs) {
      const key = songKey(song);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(song);
    }
    this.editingSongs.set(unique);
  }

  closeEditor(): void {
    this.editingSongs.set([]);
  }

  async perform(
    target: ActionTarget,
    action: EntryAction,
    anchor?: HTMLElement | MouseEvent,
  ): Promise<boolean> {
    const effectiveAnchor = anchor ?? this.activeAnchor;
    this.activeAnchor = null;

    const playable = target.songs.filter(isPlayable);
    if (action === 'play') await this.playback.playSongs(target.songs, effectiveAnchor);
    else if (action === 'shuffle') await this.playback.playSongs(shuffled(target.songs), effectiveAnchor);
    else if (action === 'queue') await this.playback.enqueue(playable, null, false, effectiveAnchor);
    else if (action === 'play-next') {
      await this.playback.enqueue(playable, this.songsService.currentQueueTaskId(), true, effectiveAnchor);
    } else if (action === 'analyze') {
      this.startTargetedAnalysis(target, false);
    } else if (action === 'upgrade-stems') {
      this.startTargetedAnalysis(target, true);
    } else if (action === 'fetch-lyrics') {
      this.startTargetedLyricsFetch(target);
    } else if (action === 'fetch-metadata') {
      this.startTargetedMetadataFetch(target);
    } else if (action === 'fetch-covers') {
      this.startTargetedCoversFetch(target);
    } else if (action === 'edit') {
      if (target.songs.length) this.openEditor(target.songs);
    } else if (action === 'open') {
      this.open(this.keyOf(target));
    } else if (action === 'go-album' && target.songs[0]) {
      const key = canonicalAlbumKey(target.songs[0], this.settings.artistDelimiters());
      this.open(`album:${key}`);
    } else if (action === 'go-artist' && target.songs[0]) {
      const artists = splitMetadataValues(
        songArtist(target.songs[0]),
        this.settings.artistDelimiters(),
        'artist',
      );
      const artist = artists[0] ?? songArtist(target.songs[0]);
      this.open(`artist:${canonicalArtistKey(artist)}`);
    } else if (action === 'delete') {
      await this.deleteSongs(target);
    } else if (action === 'delete-playlist' && target.playlistId) {
      const ok = await this.confirmAction({
        title: 'Delete playlist?',
        message: `Remove “${target.title}” from your playlists?`,
        detail: 'Songs in this playlist will stay untouched in your catalog.',
        confirmLabel: 'Delete playlist',
      });
      if (!ok) return true;
      await firstValueFrom(this.playlists.delete(target.playlistId));
      this.toast.notify({
        kind: 'info',
        icon: 'trash',
        message: `Deleted playlist “${target.title}”`,
      });
    } else if (action.startsWith('playlist:')) {
      await this.addToPlaylist(action.slice('playlist:'.length), target.songs);
    } else if (action.startsWith('new-playlist:')) {
      await this.addToNewPlaylist(action.slice('new-playlist:'.length), target.songs);
    } else {
      return false;
    }
    return true;
  }

  async addToPlaylist(id: string, songs: SongManifest[]): Promise<void> {
    try {
      const playlist = await firstValueFrom(this.playlists.addSongs(id, songs));
      const covers: string[] = [];
      for (const song of songs) {
        const url = songCover(song);
        if (url && !covers.includes(url)) {
          covers.push(url);
          if (covers.length >= 3) break;
        }
      }
      this.toast.notify({
        slotKey: 'playlist-add',
        kind: 'success',
        eyebrow: 'Added to playlist',
        message: playlist.name,
        detail:
          songs.length === 1 ? songTitle(songs[0]) : `${songs.length} songs added`,
        covers,
        coverCount: songs.length > 1 ? songs.length : undefined,
        icon: 'playlist',
      });
    } catch {
      this.toast.error('Could not add to the playlist');
    }
  }

  async addToNewPlaylist(name: string, songs: SongManifest[]): Promise<void> {
    try {
      const created = await firstValueFrom(this.playlists.create(name));
      await this.addToPlaylist(created.id, songs);
    } catch {
      this.toast.error('Could not create the playlist');
    }
  }

  open(entryKey: string): void {
    this.library.pendingOpen.set(entryKey);
    void this.router.navigateByUrl('/catalog');
  }

  private uniqueSongTargets(songs: readonly SongManifest[]): {
    refs: SongTarget[];
    label: string;
    covers: string[];
    coverCount?: number;
  } {
    const seen = new Set<string>();
    const unique: SongManifest[] = [];
    for (const song of songs) {
      const key = `${song.artist}\u0000${song.album}\u0000${song.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(song);
    }
    const label =
      unique.length === 1
        ? `“${songTitle(unique[0])}”`
        : `${unique.length} songs`;
    const covers = this.collectCovers(unique);
    return {
      refs: unique.map(({ artist, album, title }) => ({ artist, album, title })),
      label,
      covers,
      coverCount: unique.length > 1 ? unique.length : undefined,
    };
  }

  private collectCovers(songs: readonly SongManifest[]): string[] {
    const covers: string[] = [];
    for (const song of songs) {
      const url = songCover(song);
      if (url && !covers.includes(url)) {
        covers.push(url);
        if (covers.length >= 3) break;
      }
    }
    return covers;
  }

  private startTargetedLyricsFetch(target: ActionTarget): void {
    const { refs, label, covers, coverCount } = this.uniqueSongTargets(target.songs);
    if (!refs.length) return;
    this.libraryTools.startBatchLyrics('upgrade', false, {
      songs: refs,
      feedback: { toast: true, label, covers, coverCount },
    });
  }

  private startTargetedMetadataFetch(target: ActionTarget): void {
    const { refs, label, covers, coverCount } = this.uniqueSongTargets(target.songs);
    if (!refs.length) return;
    this.libraryTools.startBatchMetadata(
      {
        fields: [...TARGETED_METADATA_FIELDS],
        conflict_policy: 'missing_only',
        dry_run: false,
        songs: refs,
      },
      { toast: true, label, covers, coverCount },
    );
  }

  private startTargetedCoversFetch(target: ActionTarget): void {
    const { refs, label, covers, coverCount } = this.uniqueSongTargets(target.songs);
    if (!refs.length) return;
    this.libraryTools.startBatchCovers(false, false, {
      songs: refs,
      feedback: { toast: true, label, covers, coverCount },
    });
  }

  private startTargetedAnalysis(target: ActionTarget, saveKaraokeStems: boolean): void {
    const seen = new Set<string>();
    const eligible: SongManifest[] = [];
    for (const song of target.songs) {
      if (saveKaraokeStems ? !hasVocalStem(song) : !isPlayable(song)) continue;
      const key = `${song.artist}\u0000${song.album}\u0000${song.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      eligible.push(song);
    }

    if (!eligible.length) {
      this.toast.error(
        saveKaraokeStems
          ? 'None of the selected songs have a vocal stem to split.'
          : 'None of the selected songs can be analyzed.',
      );
      return;
    }

    const label =
      eligible.length === 1
        ? `“${songTitle(eligible[0])}”`
        : `${eligible.length} songs`;
    const hasStudio = eligible.some((s) => !s.is_midi_only);
    const covers = this.collectCovers(eligible);

    // 3-stem queue upgrades already run post-split vocal analysis on the new (Lead Vocals) stem.
    this.libraryTools.startAnalysis(
      {
        vocal_range: !saveKaraokeStems,
        musical_key: !saveKaraokeStems && hasStudio,
        bpm: !saveKaraokeStems && hasStudio,
        replaygain: !saveKaraokeStems && hasStudio,
        missing_only: false,
        save_karaoke_stems: saveKaraokeStems,
        songs: eligible.map(({ artist, album, title }) => ({ artist, album, title })),
      },
      {
        toast: true,
        label,
        covers,
        coverCount: eligible.length > 1 ? eligible.length : undefined,
      },
    );
  }

  private keyOf(target: ActionTarget): string {
    const first = target.songs[0];
    if (target.kind === 'playlist') return `playlist:${target.playlistId}`;
    if (target.kind === 'artist') return `artist:${canonicalArtistKey(target.title)}`;
    if (target.kind === 'genre') return `genre:${genreKey(target.title)}`;
    if (first) return `album:${canonicalAlbumKey(first, this.settings.artistDelimiters())}`;
    return `album:${target.title}`;
  }

  private confirmAction(opts: {
    title: string;
    message: string;
    detail?: string;
    confirmLabel?: string;
  }): Promise<boolean> {
    return new Promise((resolve) => {
      const overlayRef = this.overlay.create({
        hasBackdrop: true,
        backdropClass: 'cdk-overlay-dark-backdrop',
        positionStrategy: this.overlay.position().global().centerHorizontally().centerVertically(),
        scrollStrategy: this.overlay.scrollStrategies.block(),
      });
      const ref = overlayRef.attach(new ComponentPortal(ConfirmDialog));
      ref.setInput('title', opts.title);
      ref.setInput('message', opts.message);
      if (opts.detail) ref.setInput('detail', opts.detail);
      ref.setInput('confirmLabel', opts.confirmLabel ?? 'Delete');

      let resolved = false;
      const finish = (result: boolean): void => {
        if (resolved) return;
        resolved = true;
        overlayRef.dispose();
        resolve(result);
      };
      ref.instance.confirmed.subscribe(() => finish(true));
      ref.instance.cancelled.subscribe(() => finish(false));
      overlayRef.backdropClick().subscribe(() => ref.instance.cancel());
    });
  }

  private async deleteSongs(target: ActionTarget): Promise<void> {
    const count = target.songs.length;
    if (!count) return;
    const isSingle = count === 1;
    const ok = await this.confirmAction({
      title: isSingle ? 'Delete song from disk?' : `Delete ${count} songs from disk?`,
      message: isSingle
        ? `Permanently delete “${target.title}” from your drive?`
        : `Permanently delete ${count} songs from your drive?`,
      detail: 'Separated stems, lyrics, and cover files will be removed. This cannot be undone.',
      confirmLabel: isSingle ? 'Delete permanently' : `Delete ${count} songs`,
    });
    if (!ok) return;

    const deleted: SongManifest[] = [];
    let failed = 0;
    for (const song of target.songs) {
      try {
        await firstValueFrom(this.songsService.deleteSong(song));
        deleted.push(song);
      } catch (error: unknown) {
        console.error(`Could not delete "${song.title}":`, error);
        failed++;
      }
    }

    if (deleted.length) {
      this.library.removeSongs(deleted);
      this.playlists.refresh();
      this.libraryTools.refreshStats(true);
      this.toast.notify({
        kind: 'info',
        icon: 'trash',
        message:
          deleted.length === 1 ? `Deleted “${target.title}”` : `Deleted ${deleted.length} songs`,
      });
    }
    if (failed) {
      this.toast.error(`Could not delete ${failed} ${failed === 1 ? 'song' : 'songs'}.`);
    }
  }
}

const shuffled = <T>(items: T[]): T[] => {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};