import {
  AlbumEntry,
  ArtistEntry,
  SearchFilters,
  SearchHit,
  SearchKindFilter,
  SearchablePlaylist,
  hasAudioStemsLocal,
  songCover,
  songKey,
  songQualityBonus,
} from './catalog.models';
import { SongManifest, songAlbum, songArtist, songTitle } from '../api/songs.service';
import { recommendSoloKey } from '../party/vocal-fit';

const CODE_QUERY_RE = /^\d{4,7}$/;
const APOSTROPHE_RE = /['\u2018\u2019\u02bc\u02bb`´]+/g;
const INWORD_BANG_RE = /(?<=[a-z])!(?=[a-z])/g;
const INWORD_AT_RE = /(?<=[a-z])@(?=[a-z])/g;
const INWORD_DOLLAR_RE = /(?<=[a-z0-9])\$(?=[a-z])|(?<=[a-z])\$(?=[a-z0-9])|(?<![a-z0-9])\$(?=[a-z]{2,})/g;
const ACRONYM_DOT_RE = /(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu;
const RNB_RE = /\br\s*&\s*b\b/g;
const AMP_PLUS_RE = /\s*[&+]\s*/g;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const APOS_SPLIT_RE = /([\p{L}\p{N}]{2,})['\u2018\u2019\u02bc\u02bb`´]+([\p{L}\p{N}]{2,})/gu;

// Reusable module-level scratch buffers so fuzzy search allocates zero TypedArrays per keystroke.
let editBufSize = 64;
let editPrev2 = new Int16Array(editBufSize);
let editPrev1 = new Int16Array(editBufSize);
let editCurr = new Int16Array(editBufSize);

function ensureEditBuffers(needed: number): void {
  if (needed <= editBufSize) return;
  editBufSize = Math.max(needed, editBufSize * 2);
  editPrev2 = new Int16Array(editBufSize);
  editPrev1 = new Int16Array(editBufSize);
  editCurr = new Int16Array(editBufSize);
}

/**
 * Punctuation-insensitive search normalization matching the SQLite FTS5 backend:
 * - Strips diacritics and apostrophes (`didn't` -> `didnt`, `won't` -> `wont`, `'Di` -> `di`, `Sa'yo` -> `sayo`)
 * - Folds stylized symbols (`P!nk` -> `pink`, `Ke$ha` -> `kesha`, `R&B` -> `rnb`, `&`/`+` -> `and`)
 * - Collapses dotted abbreviations (`R.E.M.` -> `rem`, `Mr.` -> `mr`)
 */
export function foldSearchText(value: string): string {
  if (!value) return '';
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(INWORD_BANG_RE, 'i')
    .replace(INWORD_AT_RE, 'a')
    .replace(INWORD_DOLLAR_RE, 's')
    .replace(APOSTROPHE_RE, '')
    .replace(ACRONYM_DOT_RE, '')
    .replace(RNB_RE, 'rnb')
    .replace(AMP_PLUS_RE, ' and ')
    .replace(NON_ALNUM_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function compactSearchText(folded: string): string {
  return folded.replace(/\s+/g, '');
}

const tokenize = (folded: string): string[] => (folded ? folded.split(' ').filter(Boolean) : []);

/** Adds space-split tokens for two-sided apostrophe words (e.g. `Sa'yo` -> `sa`, `yo`) and `pt` -> `part`. */
function tokenizeWithAliases(raw: string, folded: string): string[] {
  const tokens = tokenize(folded);
  const seen = new Set(tokens);
  const rawLow = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  for (const m of rawLow.matchAll(APOS_SPLIT_RE)) {
    if (m[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      tokens.push(m[1]);
    }
    if (m[2] && !seen.has(m[2])) {
      seen.add(m[2]);
      tokens.push(m[2]);
    }
  }
  if (seen.has('pt') && !seen.has('part')) {
    tokens.push('part');
  }
  return tokens;
}

const initialsOf = (tokens: readonly string[]): string => tokens.map((t) => t[0] ?? '').join('');

/** Bounded zero-allocation Damerau-Levenshtein check with lossless prefix-overlap fast reject. */
function withinEditDistance(a: string, b: string, maxDist: number): boolean {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return false;
  if (a === b) return true;
  if (maxDist <= 0) return false;

  if (maxDist === 1 && la >= 2 && lb >= 2) {
    const a0 = a.charCodeAt(0);
    const a1 = a.charCodeAt(1);
    const b0 = b.charCodeAt(0);
    const b1 = b.charCodeAt(1);
    if (a0 !== b0 && a0 !== b1 && a1 !== b0 && a1 !== b1) return false;
  } else if (maxDist === 2 && la >= 3 && lb >= 3) {
    const a0 = a.charCodeAt(0);
    const a1 = a.charCodeAt(1);
    const a2 = a.charCodeAt(2);
    const b0 = b.charCodeAt(0);
    const b1 = b.charCodeAt(1);
    const b2 = b.charCodeAt(2);
    if (
      a0 !== b0 && a0 !== b1 && a0 !== b2 &&
      a1 !== b0 && a1 !== b1 && a1 !== b2 &&
      a2 !== b0 && a2 !== b1 && a2 !== b2
    ) {
      return false;
    }
  }

  ensureEditBuffers(lb + 1);
  let p2 = editPrev2;
  let p1 = editPrev1;
  let cur = editCurr;
  for (let j = 0; j <= lb; j++) p1[j] = j;

  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    const prevCa = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = p1[j] + 1;
      const ins = cur[j - 1] + 1;
      if (ins < val) val = ins;
      const sub = p1[j - 1] + cost;
      if (sub < val) val = sub;
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && prevCa === cb) {
        const trans = p2[j - 2] + 1;
        if (trans < val) val = trans;
      }
      cur[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return false;
    const tmp = p2;
    p2 = p1;
    p1 = cur;
    cur = tmp;
  }
  return p1[lb] <= maxDist;
}

function tokenMatchScore(
  qTok: string,
  targetTokens: readonly string[],
  fullText: string,
  compactText: string,
): number {
  for (let i = 0; i < targetTokens.length; i++) {
    const t = targetTokens[i];
    if (t === qTok) return i === 0 ? 22 : 18;
    if (t.startsWith(qTok)) return i === 0 ? 17 : 13;
  }
  if (qTok.length >= 2 && fullText.includes(qTok)) return 9;
  if (qTok.length >= 3 && compactText.includes(qTok)) return 10;
  if (qTok.length >= 4) {
    const maxDist = qTok.length >= 7 ? 2 : 1;
    for (let i = 0; i < targetTokens.length; i++) {
      const t = targetTokens[i];
      if (t.length >= 3 && withinEditDistance(qTok, t, maxDist)) {
        return maxDist === 1 ? 7 : 5;
      }
    }
  }
  return 0;
}

function matchesLocalSongFilters(song: SongManifest, filters?: SearchFilters): boolean {
  if (!filters) return true;
  if (filters.source === 'audio' && !hasAudioStemsLocal(song)) return false;
  if (filters.source === 'midi' && !song.has_midi_karaoke && !song.is_midi_only) return false;
  if (filters.source === 'hybrid' && !(hasAudioStemsLocal(song) && song.has_midi_karaoke)) {
    return false;
  }
  if (filters.wordSync && (song.lyrics_level ?? 'none') !== 'word') return false;
  if (filters.duets && song.is_duet !== true) return false;
  if (filters.language && filters.language !== 'all') {
    if ((song.language ?? '').trim().toLowerCase() !== filters.language.trim().toLowerCase()) {
      return false;
    }
  }
  if (filters.naturalFit) {
    if (!filters.singer) return false;
    if (recommendSoloKey(song, filters.singer).status !== 'natural') return false;
  }
  return true;
}

export interface LocalSearchIndex {
  songs: Array<{
    song: SongManifest;
    code: string;
    strippedCode: string;
    title: string;
    artist: string;
    album: string;
    compactTitle: string;
    compactArtist: string;
    compactAlbum: string;
    titleTokens: string[];
    artistTokens: string[];
    albumTokens: string[];
    titleInitials: string;
    text: string;
  }>;
  albums: Array<{
    album: AlbumEntry;
    title: string;
    artist: string;
    compactTitle: string;
    compactArtist: string;
    titleTokens: string[];
    artistTokens: string[];
    titleInitials: string;
    text: string;
  }>;
  artists: Array<{
    artist: ArtistEntry;
    title: string;
    compactTitle: string;
    titleTokens: string[];
    titleInitials: string;
    text: string;
  }>;
}

export function buildLocalSearchIndex(
  songs: readonly SongManifest[],
  albums: readonly AlbumEntry[],
  artists: readonly ArtistEntry[],
): LocalSearchIndex {
  return {
    songs: songs.map((song) => {
      const code = (song.karaoke_code ?? '').trim();
      const strippedCode = code.replace(/^0+/, '');
      const rawTitle = songTitle(song);
      const rawArtist = songArtist(song);
      const rawAlbum = songAlbum(song);
      const title = foldSearchText(rawTitle);
      const artist = foldSearchText(rawArtist);
      const album = foldSearchText(rawAlbum);
      const titleTokens = tokenizeWithAliases(rawTitle, title);
      const artistTokens = tokenizeWithAliases(rawArtist, artist);
      const albumTokens = tokenizeWithAliases(rawAlbum, album);
      return {
        song,
        code,
        strippedCode,
        title,
        artist,
        album,
        compactTitle: compactSearchText(title),
        compactArtist: compactSearchText(artist),
        compactAlbum: compactSearchText(album),
        titleTokens,
        artistTokens,
        albumTokens,
        titleInitials: initialsOf(titleTokens),
        text: `${title} ${artist} ${album} ${code} ${strippedCode}`.trim(),
      };
    }),
    albums: albums.map((album) => {
      const title = foldSearchText(album.displayAlbum);
      const artist = foldSearchText(album.displayArtist);
      const titleTokens = tokenizeWithAliases(album.displayAlbum, title);
      const artistTokens = tokenizeWithAliases(album.displayArtist, artist);
      return {
        album,
        title,
        artist,
        compactTitle: compactSearchText(title),
        compactArtist: compactSearchText(artist),
        titleTokens,
        artistTokens,
        titleInitials: initialsOf(titleTokens),
        text: `${title} ${artist}`.trim(),
      };
    }),
    artists: artists.map((artist) => {
      const title = foldSearchText(artist.displayArtist);
      const titleTokens = tokenizeWithAliases(artist.displayArtist, title);
      return {
        artist,
        title,
        compactTitle: compactSearchText(title),
        titleTokens,
        titleInitials: initialsOf(titleTokens),
        text: title,
      };
    }),
  };
}

function capBalancedHits(
  scored: readonly { hit: SearchHit }[],
  kind: SearchKindFilter,
  limit: number,
): SearchHit[] {
  if (kind !== 'all') {
    return scored.slice(0, limit).map((entry) => entry.hit);
  }
  const caps: Record<SearchHit['kind'], number> = {
    song: 12,
    artist: 4,
    album: 4,
    playlist: 3,
  };
  const counts: Record<SearchHit['kind'], number> = {
    song: 0,
    artist: 0,
    album: 0,
    playlist: 0,
  };
  const out: SearchHit[] = [];
  for (const entry of scored) {
    if (counts[entry.hit.kind] >= caps[entry.hit.kind]) continue;
    counts[entry.hit.kind] += 1;
    out.push(entry.hit);
    if (out.length >= limit) break;
  }
  return out;
}

export function applySearchHeuristics(
  rawQuery: string,
  hits: readonly SearchHit[],
  historyBoost: (query: string, hit: SearchHit) => number,
  kind: SearchKindFilter = 'all',
  limit = 24,
): SearchHit[] {
  if (!hits.length) return [];
  const normQ = foldSearchText(rawQuery);
  if (!normQ) return hits.slice(0, limit);

  const compactQ = compactSearchText(normQ);
  const qTokens = tokenize(normQ);
  const isCodeQuery = CODE_QUERY_RE.test(normQ);
  const strippedCode = normQ.replace(/^0+/, '') || '0';

  const scored = hits.map((hit, idx) => {
    const titleNorm = foldSearchText(hit.title);
    const subNorm = foldSearchText(hit.subtitle);
    const titleComp = compactSearchText(titleNorm);
    const subComp = compactSearchText(subNorm);
    const titleTokens = tokenizeWithAliases(hit.title, titleNorm);
    const subTokens = tokenizeWithAliases(hit.subtitle, subNorm);
    let score = Math.max(0, 32 - idx * 1.1);

    if (hit.kind === 'song' && hit.songs[0]) {
      const song = hit.songs[0];
      const code = (song.karaoke_code ?? '').trim();
      const codeStripped = code.replace(/^0+/, '');
      if (isCodeQuery && code && (code === normQ || codeStripped === strippedCode)) {
        score += code === normQ ? 180 : 165;
      }
      score += songQualityBonus(song);
    }

    if (titleNorm === normQ || (compactQ.length >= 3 && titleComp === compactQ)) {
      score += hit.kind === 'artist' ? 115 : hit.kind === 'album' ? 105 : 120;
    } else if (titleNorm.startsWith(normQ) || (compactQ.length >= 3 && titleComp.startsWith(compactQ))) {
      score += hit.kind === 'artist' ? 88 : hit.kind === 'album' ? 78 : 86;
    } else if (titleNorm.includes(normQ) || (compactQ.length >= 3 && titleComp.includes(compactQ))) {
      score += 54;
    } else if (subNorm.includes(normQ) || (compactQ.length >= 3 && subComp.includes(compactQ))) {
      score += 28;
    }

    if (qTokens.length > 0) {
      let tokenSum = 0;
      let matchedAll = true;
      for (const tok of qTokens) {
        const tScore = tokenMatchScore(tok, titleTokens, titleNorm, titleComp);
        const sScore = tokenMatchScore(tok, subTokens, subNorm, subComp) * 0.72;
        const best = Math.max(tScore, sScore);
        if (best <= 0) matchedAll = false;
        tokenSum += best;
      }
      score += tokenSum;
      if (matchedAll && qTokens.length > 1) score += 16;
    }

    if (hit.kind === 'artist' && (hit.songCount ?? 0) > 1) {
      score += Math.min(8, Math.log2(hit.songCount ?? 1) * 1.6);
    }

    score += historyBoost(rawQuery, hit);
    return { hit, score, idx };
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return capBalancedHits(scored, kind, limit);
}

export function searchLocalCatalog(
  query: string,
  index: LocalSearchIndex,
  songIndex: ReadonlyMap<string, SongManifest>,
  playlists: readonly SearchablePlaylist[],
  historyBoost: (query: string, hit: SearchHit) => number,
  limit = 24,
  filters?: SearchFilters,
): SearchHit[] {
  const q = foldSearchText(query);
  if (!q) return [];

  const compactQ = compactSearchText(q);
  const qTokens = tokenize(q);
  if (!qTokens.length) return [];

  const kind = filters?.kind ?? 'all';
  const hasSongFilters = Boolean(
    (filters?.source && filters.source !== 'all') ||
      filters?.wordSync ||
      filters?.duets ||
      filters?.naturalFit ||
      (filters?.language && filters.language !== 'all'),
  );

  const isCodeQuery = CODE_QUERY_RE.test(q);
  const strippedQ = q.replace(/^0+/, '') || '0';

  const wantSongs = kind === 'all' || kind === 'songs';
  const wantArtists = kind === 'all' || kind === 'artists';
  const wantAlbums = kind === 'all' || kind === 'albums';
  const wantPlaylists = kind === 'playlists' || (kind === 'all' && !hasSongFilters);

  const scoredHits: { hit: SearchHit; score: number }[] = [];

  if (wantSongs) {
    for (const entry of index.songs) {
      if (!matchesLocalSongFilters(entry.song, filters)) continue;

      let score = 0;
      let matched = false;

      if (isCodeQuery && entry.code && (entry.code === q || entry.strippedCode === strippedQ)) {
        score += entry.code === q ? 220 : 205;
        matched = true;
      }

      if (entry.title === q || (compactQ.length >= 3 && entry.compactTitle === compactQ)) {
        score += 130;
        matched = true;
      } else if (
        entry.title.startsWith(q) ||
        (compactQ.length >= 3 && entry.compactTitle.startsWith(compactQ))
      ) {
        score += 95;
        matched = true;
      } else if (
        entry.title.includes(q) ||
        (compactQ.length >= 3 && entry.compactTitle.includes(compactQ))
      ) {
        score += 64;
        matched = true;
      } else if (
        entry.artist === q ||
        (compactQ.length >= 3 && entry.compactArtist === compactQ)
      ) {
        score += 78;
        matched = true;
      } else if (
        entry.artist.startsWith(q) ||
        (compactQ.length >= 3 && entry.compactArtist.startsWith(compactQ))
      ) {
        score += 56;
        matched = true;
      } else if (
        entry.text.includes(q) ||
        (compactQ.length >= 3 && entry.compactArtist.includes(compactQ))
      ) {
        score += 42;
        matched = true;
      }

      let allTokensOk = true;
      let tokenSum = 0;
      let titleHits = 0;
      let artistHits = 0;
      for (const tok of qTokens) {
        const ts = tokenMatchScore(tok, entry.titleTokens, entry.title, entry.compactTitle);
        const as = tokenMatchScore(tok, entry.artistTokens, entry.artist, entry.compactArtist);
        const als =
          tokenMatchScore(tok, entry.albumTokens, entry.album, entry.compactAlbum) * 0.65;
        const best = Math.max(ts * 1.15, as * 0.9, als);
        if (best <= 0) {
          allTokensOk = false;
          break;
        }
        if (ts > 0) titleHits++;
        if (as > 0) artistHits++;
        tokenSum += best;
      }

      if (allTokensOk) {
        matched = true;
        score += tokenSum;
        if (qTokens.length > 1) {
          score += 14;
          if (titleHits > 0 && artistHits > 0) score += 12;
        }
      } else if (
        !matched &&
        qTokens.length === 1 &&
        q.length >= 3 &&
        q.length <= 6 &&
        entry.titleInitials.startsWith(q)
      ) {
        matched = true;
        score += 46;
      }

      if (!matched) continue;

      score += songQualityBonus(entry.song);

      const hit: SearchHit = {
        kind: 'song',
        key: `song:${songKey(entry.song)}`,
        title: songTitle(entry.song),
        subtitle: `${songArtist(entry.song)} • ${songAlbum(entry.song)}`,
        coverUrl: songCover(entry.song),
        songs: [entry.song],
        songCount: 1,
      };
      score += historyBoost(query, hit);
      scoredHits.push({ hit, score });
    }
  }

  if (wantArtists) {
    for (const entry of index.artists) {
      const filteredSongs = hasSongFilters
        ? entry.artist.songs.filter((s) => matchesLocalSongFilters(s, filters))
        : entry.artist.songs;
      if (hasSongFilters && !filteredSongs.length) continue;

      let score = 0;
      let matched = false;
      if (entry.title === q || (compactQ.length >= 3 && entry.compactTitle === compactQ)) {
        score += 136;
        matched = true;
      } else if (
        entry.title.startsWith(q) ||
        (compactQ.length >= 3 && entry.compactTitle.startsWith(compactQ))
      ) {
        score += 100;
        matched = true;
      } else if (
        entry.title.includes(q) ||
        (compactQ.length >= 3 && entry.compactTitle.includes(compactQ))
      ) {
        score += 66;
        matched = true;
      }

      let allTokensOk = true;
      let tokenSum = 0;
      for (const tok of qTokens) {
        const ts = tokenMatchScore(tok, entry.titleTokens, entry.title, entry.compactTitle);
        if (ts <= 0) {
          allTokensOk = false;
          break;
        }
        tokenSum += ts;
      }
      if (allTokensOk) {
        matched = true;
        score += tokenSum + (qTokens.length > 1 ? 12 : 0);
      }

      if (!matched) continue;

      score += Math.min(8, Math.log2(Math.max(1, filteredSongs.length)) * 1.6);

      const hit: SearchHit = {
        kind: 'artist',
        key: `artist:${entry.artist.key}`,
        title: entry.artist.displayArtist,
        subtitle: `Artist • ${filteredSongs.length} ${filteredSongs.length === 1 ? 'song' : 'songs'}`,
        coverUrl: entry.artist.coverUrl,
        songs: filteredSongs,
        songCount: filteredSongs.length,
      };
      score += historyBoost(query, hit);
      scoredHits.push({ hit, score });
    }
  }

  if (wantAlbums) {
    for (const entry of index.albums) {
      const filteredSongs = hasSongFilters
        ? entry.album.songs.filter((s) => matchesLocalSongFilters(s, filters))
        : entry.album.songs;
      if (hasSongFilters && !filteredSongs.length) continue;

      let score = 0;
      let matched = false;
      if (entry.title === q || (compactQ.length >= 3 && entry.compactTitle === compactQ)) {
        score += 122;
        matched = true;
      } else if (
        entry.title.startsWith(q) ||
        (compactQ.length >= 3 && entry.compactTitle.startsWith(compactQ))
      ) {
        score += 88;
        matched = true;
      } else if (
        entry.title.includes(q) ||
        (compactQ.length >= 3 && entry.compactTitle.includes(compactQ))
      ) {
        score += 58;
        matched = true;
      } else if (
        entry.artist.includes(q) ||
        (compactQ.length >= 3 && entry.compactArtist.includes(compactQ))
      ) {
        score += 38;
        matched = true;
      }

      let allTokensOk = true;
      let tokenSum = 0;
      for (const tok of qTokens) {
        const ts = tokenMatchScore(tok, entry.titleTokens, entry.title, entry.compactTitle);
        const as =
          tokenMatchScore(tok, entry.artistTokens, entry.artist, entry.compactArtist) * 0.78;
        const best = Math.max(ts, as);
        if (best <= 0) {
          allTokensOk = false;
          break;
        }
        tokenSum += best;
      }
      if (allTokensOk) {
        matched = true;
        score += tokenSum + (qTokens.length > 1 ? 10 : 0);
      }

      if (!matched) continue;

      const hit: SearchHit = {
        kind: 'album',
        key: `album:${entry.album.key}`,
        title: entry.album.displayAlbum,
        subtitle: `Album • ${entry.album.displayArtist}`,
        coverUrl: entry.album.coverUrl,
        songs: filteredSongs,
        songCount: filteredSongs.length,
      };
      score += historyBoost(query, hit);
      scoredHits.push({ hit, score });
    }
  }

  if (wantPlaylists) {
    for (const playlist of playlists) {
      const name = foldSearchText(playlist.name);
      const compactName = compactSearchText(name);
      const tokens = tokenizeWithAliases(playlist.name, name);
      let score = 0;
      let matched = false;

      if (name === q || (compactQ.length >= 3 && compactName === compactQ)) {
        score += 118;
        matched = true;
      } else if (name.startsWith(q) || (compactQ.length >= 3 && compactName.startsWith(compactQ))) {
        score += 86;
        matched = true;
      } else if (name.includes(q) || (compactQ.length >= 3 && compactName.includes(compactQ))) {
        score += 54;
        matched = true;
      }

      let allTokensOk = true;
      let tokenSum = 0;
      for (const tok of qTokens) {
        const ts = tokenMatchScore(tok, tokens, name, compactName);
        if (ts <= 0) {
          allTokensOk = false;
          break;
        }
        tokenSum += ts;
      }
      if (allTokensOk) {
        matched = true;
        score += tokenSum;
      }

      if (!matched) continue;

      const members = playlist.songs
        .map((ref) => songIndex.get(songKey(ref)))
        .filter((song): song is SongManifest => !!song);
      const hit: SearchHit = {
        kind: 'playlist',
        key: `playlist:${playlist.id}`,
        title: playlist.name,
        subtitle: `Playlist • ${playlist.song_count} ${playlist.song_count === 1 ? 'song' : 'songs'}`,
        coverUrl: playlist.cover_urls[0] ?? null,
        songs: members,
        songCount: playlist.song_count,
        playlistId: playlist.id,
      };
      score += historyBoost(query, hit);
      scoredHits.push({ hit, score });
    }
  }

  scoredHits.sort(
    (a, b) =>
      b.score - a.score ||
      a.hit.title.localeCompare(b.hit.title, undefined, { sensitivity: 'base' }),
  );
  return capBalancedHits(scoredHits, kind, limit);
}