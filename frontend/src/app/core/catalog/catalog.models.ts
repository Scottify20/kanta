import type { QueueItem } from './queue.models';
import {
  canonicalArtistKey,
  metadataValueKey,
  splitMetadataValues,
} from '../../shared/util/metadata-delimiters';
import type { UserProfile } from '../party/party-session.models';
import type {
  CatalogLanguage,
  SearchKindFilter,
  SearchSourceFilter,
  SongManifest,
} from '../api/songs.service';

export type { CatalogLanguage, SearchKindFilter, SearchSourceFilter };

export type CatalogTab = 'songs' | 'genres' | 'albums' | 'artists' | 'playlists';
export type LyricsFilter = 'all' | 'word' | 'line' | 'duet' | 'none';
export type SortMode =
  | 'az'
  | 'za'
  | 'recent'
  | 'best-fit'
  | 'artist'
  | 'album'
  | 'year-new'
  | 'year-old'
  | 'longest'
  | 'shortest'
  | 'most-songs';

export interface CatalogEntry {
  key: string;
  kind: 'song' | 'album' | 'artist' | 'genre' | 'playlist';
  title: string;
  subtitle: string;
  covers: string[];
  songs: SongManifest[];
  playlistId?: string;
  added: number;
  artist: string;
  album: string;
  year: number;
  duration: number;
  count: number;
}

export const genreKey = (genre: string): string => metadataValueKey(genre);

export type ProcessingQueueMap = Map<string, QueueItem>;

export interface SongRef {
  artist: string;
  album: string;
  title: string;
  is_duet?: boolean;
}

export interface AlbumEntry {
  key: string;
  artist: string;
  album: string;
  displayArtist: string;
  displayAlbum: string;
  coverUrl: string | null;
  songs: SongManifest[];
}

export interface ArtistEntry {
  key: string;
  artist: string;
  displayArtist: string;
  coverUrl: string | null;
  albums: AlbumEntry[];
  songs: SongManifest[];
}

export interface GenreEntry {
  key: string;
  displayGenre: string;
  coverUrls: string[];
  songs: SongManifest[];
}

export interface SearchHit {
  kind: 'song' | 'album' | 'artist' | 'playlist';
  key: string;
  title: string;
  subtitle: string;
  coverUrl: string | null;
  songs: SongManifest[];
  songCount?: number;
  artistRaw?: string;
  playlistId?: string;
}

export interface SearchFilters {
  kind?: SearchKindFilter;
  source?: SearchSourceFilter;
  wordSync?: boolean;
  duets?: boolean;
  naturalFit?: boolean;
  language?: string;
  singer?: UserProfile | null;
}

export interface PagedSongsQuery {
  sort: string;
  lyricsFilter: string;
  sourceFilter: string;
  language?: string;
  singerMinHz?: number | null;
  singerMaxHz?: number | null;
  singerTessituraMaxHz?: number | null;
}

export interface SearchablePlaylist {
  id: string;
  name: string;
  song_count: number;
  cover_urls: string[];
  songs: readonly SongRef[];
}

/** Above this threshold, the catalog switches automatically to SQLite windowed pagination + FTS5 search. */
export const PAGED_MODE_THRESHOLD = 2000;
export const PAGE_SIZE = 150;

export const songKey = (song: SongRef): string =>
  `${song.artist}\u0000${song.album}\u0000${song.title}`;

export const songCover = (song: SongManifest): string | null =>
  song.cover_url ??
  (song.covers.find((cover) => /\.(?:jpe?g|png|webp|gif|bmp|avif|svg)$/i.test(cover.name)) ??
    song.covers[0])?.url ??
  null;

/** Canonical album grouping key matching SQLite `compute_album_group_key()` across feat./& variants. */
export function canonicalAlbumKey(
  song: Pick<SongManifest, 'artist' | 'album' | 'display_artist' | 'display_album' | 'album_artist'>,
  artistDelimiters: readonly string[],
): string {
  const dispAlbum = song.display_album || song.album;
  const albNorm = metadataValueKey(dispAlbum) || 'unknown album';
  const albumArtist = song.album_artist?.trim();
  const ownerRaw = albumArtist
    ? albumArtist
    : (splitMetadataValues(song.display_artist || song.artist, artistDelimiters, 'artist')[0] ??
      (song.display_artist || song.artist));
  const ownerKey = canonicalArtistKey(ownerRaw) || 'unknown artist';
  return `${ownerKey}\u0000${albNorm}`;
}

export const hasCompleteStems = (song: SongManifest): boolean =>
  song.stems.some((f) => /\(vocals\)\.[a-z0-9]+$/i.test(f.name)) &&
  song.stems.some((f) => /\(instrumental\)\.[a-z0-9]+$/i.test(f.name));

export const hasAudioStemsLocal = (song: SongManifest): boolean =>
  song.stems.some((f) => /\((?:lead\s+)?vocals\)\.[a-z0-9]+$/i.test(f.name)) &&
  song.stems.some((f) => /\(instrumental\)\.[a-z0-9]+$/i.test(f.name));

export function songQualityBonus(song: SongManifest): number {
  let bonus = 0;
  const hasAudio = hasAudioStemsLocal(song);
  if (hasAudio && song.has_midi_karaoke) bonus += 5;
  else if (hasAudio) bonus += 3;
  if (song.lyrics_level === 'word') bonus += 3;
  else if (song.lyrics_level === 'line') bonus += 1.5;
  return bonus;
}