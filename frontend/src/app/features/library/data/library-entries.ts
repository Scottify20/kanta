import { AlbumEntry, ArtistEntry, GenreEntry, songCover, songKey } from '../../../shared/services/library.service';
import { Playlist } from '../../../shared/services/playlists.service';
import { SongManifest, songAlbum, songArtist, songTitle } from '../../../shared/services/songs.service';
import { recommendSoloKey, type UserProfile } from '../../../shared/services/party-session.service';
import {
  DEFAULT_GENRE_DELIMITERS,
  isAlbumPlaceholder,
  isUnknownPlaceholder,
  metadataValueKey,
  splitMetadataValues,
} from '../../../shared/util/metadata-delimiters';

export type LibraryTab = 'songs' | 'genres' | 'albums' | 'artists' | 'playlists';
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

export const SORT_LABELS: Record<SortMode, string> = {
  az: 'Title (A–Z)',
  za: 'Title (Z–A)',
  recent: 'Recently added',
  'best-fit': 'Voice fit',
  artist: 'Artist',
  album: 'Album',
  'year-new': 'Newest year',
  'year-old': 'Oldest year',
  longest: 'Longest',
  shortest: 'Shortest',
  'most-songs': 'Most songs',
};

export const SORT_MODES: Record<LibraryTab, SortMode[]> = {
  songs: ['best-fit', 'az', 'za', 'artist', 'album', 'year-new', 'year-old', 'recent', 'shortest', 'longest'],
  genres: ['az', 'za', 'most-songs', 'year-new', 'year-old', 'recent', 'shortest', 'longest'],
  albums: ['az', 'za', 'artist', 'year-new', 'year-old', 'recent', 'most-songs'],
  artists: ['az', 'za', 'most-songs', 'recent'],
  playlists: ['az', 'za', 'most-songs', 'longest', 'shortest'],
};

export interface LibraryEntry {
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

const BASE_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const songEntryCache = new WeakMap<SongManifest, LibraryEntry>();

const yearOf = (song: SongManifest): number => parseInt(String(song.year ?? ''), 10) || 0;
const stats = (songs: SongManifest[]) => ({
  year: songs.reduce((max, song) => Math.max(max, yearOf(song)), 0),
  duration: songs.reduce((sum, song) => sum + Number(song.duration_seconds ?? 0), 0),
  count: songs.length,
});

const newest = (songs: SongManifest[]): number =>
  songs.reduce((max, song) => Math.max(max, Number(song.date_added ?? 0)), 0);

export const songEntry = (song: SongManifest): LibraryEntry => {
  const cached = songEntryCache.get(song);
  if (cached) return cached;

  const artist = songArtist(song);
  const album = songAlbum(song);
  const cover = songCover(song);
  const entry: LibraryEntry = {
    key: `song:${songKey(song)}`,
    kind: 'song',
    title: songTitle(song),
    subtitle: `${artist} • ${album}`,
    covers: cover ? [cover] : [],
    songs: [song],
    added: Number(song.date_added ?? 0),
    artist,
    album,
    year: yearOf(song),
    duration: Number(song.duration_seconds ?? 0),
    count: 1,
  };
  songEntryCache.set(song, entry);
  return entry;
};

export const albumEntry = (album: AlbumEntry): LibraryEntry => ({
  key: `album:${album.key}`,
  kind: 'album',
  title: album.displayAlbum,
  subtitle: album.displayArtist,
  covers: album.coverUrl ? [album.coverUrl] : [],
  songs: album.songs,
  added: newest(album.songs),
  artist: album.displayArtist,
  album: album.displayAlbum,
  ...stats(album.songs),
});

export const artistEntry = (artist: ArtistEntry): LibraryEntry => ({
  key: `artist:${artist.key}`,
  kind: 'artist',
  title: artist.displayArtist,
  subtitle: `${artist.songs.length} ${artist.songs.length === 1 ? 'song' : 'songs'}`,
  covers: artist.coverUrl ? [artist.coverUrl] : [],
  songs: artist.songs,
  added: newest(artist.songs),
  artist: artist.displayArtist,
  album: '',
  ...stats(artist.songs),
});

export const genreKey = (genre: string): string => metadataValueKey(genre);

export const genreEntry = (genre: string, songs: SongManifest[]): LibraryEntry => ({
  key: `genre:${genreKey(genre)}`,
  kind: 'genre',
  title: genre,
  subtitle: `${songs.length} ${songs.length === 1 ? 'song' : 'songs'}`,
  covers: [...new Set(songs.map(songCover).filter((cover): cover is string => !!cover))].slice(0, 4),
  songs,
  added: newest(songs),
  artist: '',
  album: '',
  ...stats(songs),
});

export const genreGroupEntry = (genre: GenreEntry): LibraryEntry => ({
  key: `genre:${genre.key}`,
  kind: 'genre',
  title: genre.displayGenre,
  subtitle: `${genre.songs.length} ${genre.songs.length === 1 ? 'song' : 'songs'}`,
  covers: genre.coverUrls,
  songs: genre.songs,
  added: newest(genre.songs),
  artist: '',
  album: '',
  ...stats(genre.songs),
});

export function genreEntries(
  songs: SongManifest[],
  delimiters: string | readonly string[] = DEFAULT_GENRE_DELIMITERS,
): LibraryEntry[] {
  const grouped = new Map<string, { label: string; songs: SongManifest[] }>();
  for (const song of songs) {
    const genres = splitMetadataValues(song.genre, delimiters, 'genre');
    for (const label of genres.length ? genres : ['Unknown genre']) {
      const key = genreKey(label);
      const group = grouped.get(key);
      if (group) group.songs.push(song);
      else grouped.set(key, { label, songs: [song] });
    }
  }
  return [...grouped.values()].map(({ label, songs: genreSongs }) => genreEntry(label, genreSongs));
}

export function playlistEntry(playlist: Playlist, all: Map<string, SongManifest>): LibraryEntry {
  const songs = playlist.songs
    .map((ref) => all.get(songKey(ref)))
    .filter((song): song is SongManifest => !!song);
  return {
    key: `playlist:${playlist.id}`,
    kind: 'playlist',
    title: playlist.name,
    subtitle: `${playlist.song_count} ${playlist.song_count === 1 ? 'song' : 'songs'}`,
    covers: playlist.cover_urls,
    songs,
    playlistId: playlist.id,
    added: 0,
    artist: '',
    album: '',
    ...stats(songs),
  };
}

function unknownRankForEntry(entry: LibraryEntry): number {
  if (entry.kind === 'song' || entry.kind === 'playlist') return 0;
  return isUnknownPlaceholder(entry.title) ? 1 : 0;
}

export function sortEntries(entries: LibraryEntry[], mode: SortMode): LibraryEntry[] {
  const compareText = BASE_COLLATOR.compare;
  const byTitle = (a: LibraryEntry, b: LibraryEntry): number => compareText(a.title, b.title);
  const byNumber = (pick: (e: LibraryEntry) => number, desc: boolean) =>
    (a: LibraryEntry, b: LibraryEntry): number => {
      const x = pick(a);
      const y = pick(b);
      if (!x !== !y) return x ? -1 : 1;
      return (desc ? y - x : x - y) || byTitle(a, b);
    };
  const compareArtist = (a: LibraryEntry, b: LibraryEntry): number => {
    const aUnk = isUnknownPlaceholder(a.artist) ? 1 : 0;
    const bUnk = isUnknownPlaceholder(b.artist) ? 1 : 0;
    if (aUnk !== bUnk) return aUnk - bUnk;
    return compareText(a.artist, b.artist);
  };
  const compareAlbum = (a: LibraryEntry, b: LibraryEntry): number => {
    const aUnk = isAlbumPlaceholder(a.album) ? 1 : 0;
    const bUnk = isAlbumPlaceholder(b.album) ? 1 : 0;
    if (aUnk !== bUnk) return aUnk - bUnk;
    return compareText(a.album, b.album);
  };

  const compare: Record<SortMode, (a: LibraryEntry, b: LibraryEntry) => number> = {
    az: byTitle,
    za: (a, b) => byTitle(b, a),
    recent: byNumber((e) => e.added, true),
    'best-fit': byTitle,
    artist: (a, b) => compareArtist(a, b) || compareAlbum(a, b) || byTitle(a, b),
    album: (a, b) => compareAlbum(a, b) || byTitle(a, b),
    'year-new': byNumber((e) => e.year, true),
    'year-old': byNumber((e) => e.year, false),
    longest: byNumber((e) => e.duration, true),
    shortest: byNumber((e) => e.duration, false),
    'most-songs': byNumber((e) => e.count, true),
  };

  return [...entries].sort((a, b) => {
    const aUnk = unknownRankForEntry(a);
    const bUnk = unknownRankForEntry(b);
    if (aUnk !== bUnk) return aUnk - bUnk;
    return compare[mode](a, b);
  });
}

export function sortSongsByVocalFit(
  songs: SongManifest[],
  singer: UserProfile | null,
): SongManifest[] {
  const compareText = BASE_COLLATOR.compare;
  if (!singer) return [...songs].sort((a, b) => compareText(songTitle(a), songTitle(b)));

  const rank = { natural: 0, adjusted: 1, reach: 2, uncalibrated: 3, unanalyzed: 4 } as const;
  const scored = songs.map((song) => {
    const fit = recommendSoloKey(song, singer);
    return {
      song,
      rank: rank[fit.status],
      absShift: Math.abs(fit.semitones),
      title: songTitle(song),
    };
  });

  scored.sort(
    (a, b) => a.rank - b.rank || a.absShift - b.absShift || compareText(a.title, b.title),
  );
  return scored.map((item) => item.song);
}

/** Groups an artist's tracks cleanly by normalized album name with placeholders (Unknown/MIDI Karaoke) last. */
export function sortArtistSongs(songs: SongManifest[]): SongManifest[] {
  return [...songs].sort((a, b) => {
    const aAlb = songAlbum(a);
    const bAlb = songAlbum(b);
    const aUnk = isAlbumPlaceholder(aAlb) ? 1 : 0;
    const bUnk = isAlbumPlaceholder(bAlb) ? 1 : 0;
    if (aUnk !== bUnk) return aUnk - bUnk;
    return (
      BASE_COLLATOR.compare(metadataValueKey(aAlb), metadataValueKey(bAlb)) ||
      (a.disc_number ?? 1) - (b.disc_number ?? 1) ||
      (a.track_number ?? 0) - (b.track_number ?? 0) ||
      BASE_COLLATOR.compare(songTitle(a), songTitle(b))
    );
  });
}

export const formatRuntime = (seconds: number): string => {
  const minutes = Math.round(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)} hr ${minutes % 60} min` : `${minutes} min`;
};

export const formatTrackDuration = (seconds: number | null | undefined): string => {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = (total % 60).toString().padStart(2, '0');
  return `${mins}:${secs}`;
};