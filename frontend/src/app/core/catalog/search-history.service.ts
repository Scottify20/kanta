import { Injectable, computed, signal } from '@angular/core';

import { foldSearchText } from './catalog-search.util';
import { type SearchHit, songKey } from './catalog.models';
import { type SongManifest, songArtist } from '../api/songs.service';

const STORAGE_KEY = 'kanta.searchHeuristics.v1';
const MAX_TRACKED_ITEMS = 250;
const MAX_TRACKED_ARTISTS = 120;
const MAX_QUERIES_PER_ITEM = 10;
const HALF_LIFE_DAYS = 21;
const MS_PER_DAY = 86_400_000;
const PLAYBACK_DEBOUNCE_MS = 10_000;

interface ItemAffinity {
  count: number;
  lastUsed: number;
  queries: Record<string, number>;
}

interface ArtistAffinity {
  count: number;
  lastUsed: number;
}

interface StoredHeuristics {
  v: 1;
  items: Record<string, ItemAffinity>;
  artists: Record<string, ArtistAffinity>;
}

function tokenize(folded: string): string[] {
  return folded.split(' ').filter((t) => t.length >= 2);
}

function recencyDecay(lastUsedMs: number, nowMs: number): number {
  const ageDays = Math.max(0, (nowMs - lastUsedMs) / MS_PER_DAY);
  return Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
}

function extractArtistKey(hit: SearchHit): string {
  if (hit.kind === 'artist') return foldSearchText(hit.title);
  if (hit.kind === 'song' && hit.songs[0]) {
    return foldSearchText(songArtist(hit.songs[0]));
  }
  if (hit.kind === 'album') {
    const idx = hit.subtitle.indexOf('•');
    if (idx >= 0) return foldSearchText(hit.subtitle.slice(idx + 1));
  }
  return '';
}

function emptyStore(): StoredHeuristics {
  return { v: 1, items: {}, artists: {} };
}

function readStore(): StoredHeuristics {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return emptyStore();
    const parsed = JSON.parse(raw) as Partial<StoredHeuristics>;
    if (!parsed || typeof parsed !== 'object') return emptyStore();
    const items =
      parsed.items && typeof parsed.items === 'object' ? { ...parsed.items } : {};
    const artists =
      parsed.artists && typeof parsed.artists === 'object' ? { ...parsed.artists } : {};
    return { v: 1, items, artists };
  } catch {
    return emptyStore();
  }
}

/**
 * Silent search & playback personalization heuristics: weights search results using past picks,
 * actual playback history, query affinity, artist affinity, and recency decay.
 * Never exposes or renders any search/playback history list in the UI.
 */
@Injectable({ providedIn: 'root' })
export class SearchHistoryService {
  private store: StoredHeuristics = readStore();
  private readonly _version = signal(0);
  private lastPlayedKey = '';
  private lastPlayedAt = 0;

  readonly version = this._version.asReadonly();

  readonly entryCount = computed(() => {
    this._version();
    return Object.keys(this.store.items).length;
  });

  readonly hasHistory = computed(() => this.entryCount() > 0);

  recordSelection(rawQuery: string, hit: SearchHit, weight = 1): void {
    if (!hit?.key) return;
    const now = Date.now();
    const normQuery = foldSearchText(rawQuery);
    const w = Math.max(0.25, Math.min(2, weight));

    this.bumpItem(hit.key, w, now, normQuery);

    const artistKey = extractArtistKey(hit);
    if (artistKey && artistKey !== 'unknown artist') {
      this.bumpArtist(artistKey, w * 0.75, now);
    }

    this.pruneIfNeeded(now);
    this.persist();
    this._version.update((v) => v + 1);
  }

  /**
   * Silently feeds real song plays (from Catalog, Queue, or Next Track) into search ranking
   * so frequently sung tracks and favorite artists rise naturally on future searches.
   */
  recordPlayback(song: SongManifest | null | undefined, weight = 0.85): void {
    if (!song) return;
    const key = `song:${songKey(song)}`;
    const now = Date.now();
    if (key === this.lastPlayedKey && now - this.lastPlayedAt < PLAYBACK_DEBOUNCE_MS) {
      return;
    }
    this.lastPlayedKey = key;
    this.lastPlayedAt = now;

    const w = Math.max(0.25, Math.min(1.5, weight));
    this.bumpItem(key, w, now, '');

    const artistKey = foldSearchText(songArtist(song));
    if (artistKey && artistKey !== 'unknown artist') {
      this.bumpArtist(artistKey, w * 0.65, now);
    }

    this.pruneIfNeeded(now);
    this.persist();
    this._version.update((v) => v + 1);
  }

  /**
   * Computes a bounded relevance boost (0..42) for a candidate hit given the current query.
   * Balances direct query-to-item affinity, overall play/pick frequency, artist affinity, and recency.
   */
  boostFor(rawQuery: string, hit: SearchHit): number {
    const now = Date.now();
    const normQuery = foldSearchText(rawQuery);
    const qTokens = normQuery ? tokenize(normQuery) : [];

    let boost = 0;
    const item = this.store.items[hit.key];
    if (item && item.count > 0) {
      const decay = recencyDecay(item.lastUsed, now);
      boost += Math.min(14, Math.log1p(item.count) * 5.8) * decay;

      if (normQuery.length >= 2 && item.queries) {
        let bestQueryAffinity = 0;
        for (const [savedRawQ, hits] of Object.entries(item.queries)) {
          const savedQ = foldSearchText(savedRawQ);
          if (!savedQ) continue;
          const strength = Math.min(1, Math.log1p(hits) / Math.log1p(4));
          if (savedQ === normQuery) {
            bestQueryAffinity = Math.max(bestQueryAffinity, 22 * (0.65 + 0.35 * strength));
          } else if (savedQ.startsWith(normQuery) || normQuery.startsWith(savedQ)) {
            const lenRatio =
              Math.min(savedQ.length, normQuery.length) /
              Math.max(savedQ.length, normQuery.length);
            bestQueryAffinity = Math.max(
              bestQueryAffinity,
              15 * (0.55 + 0.45 * lenRatio) * (0.65 + 0.35 * strength),
            );
          } else if (qTokens.length > 0) {
            const savedTokens = tokenize(savedQ);
            if (savedTokens.length > 0) {
              const overlap = qTokens.filter((t) =>
                savedTokens.some((st) => st.startsWith(t) || t.startsWith(st)),
              ).length;
              if (overlap > 0) {
                const ratio = overlap / Math.max(qTokens.length, savedTokens.length);
                bestQueryAffinity = Math.max(
                  bestQueryAffinity,
                  10 * ratio * (0.6 + 0.4 * strength),
                );
              }
            }
          }
        }
        boost += bestQueryAffinity * decay;
      }
    }

    const artistKey = extractArtistKey(hit);
    if (artistKey) {
      const artist = this.store.artists[artistKey];
      if (artist && artist.count > 0) {
        const decay = recencyDecay(artist.lastUsed, now);
        boost += Math.min(6, Math.log1p(artist.count) * 2.4) * decay;
      }
    }

    return Math.min(42, Math.round(boost * 100) / 100);
  }

  clear(): void {
    this.store = emptyStore();
    this.lastPlayedKey = '';
    this.lastPlayedAt = 0;
    try {
      globalThis.localStorage?.removeItem(STORAGE_KEY);
    } catch {
      // Ignore unavailable storage.
    }
    this._version.update((v) => v + 1);
  }

  private bumpItem(key: string, weight: number, now: number, foldedQuery: string): void {
    const existing = this.store.items[key] ?? { count: 0, lastUsed: now, queries: {} };
    existing.count = Math.round((existing.count + weight) * 100) / 100;
    existing.lastUsed = now;

    if (foldedQuery.length >= 2) {
      existing.queries[foldedQuery] =
        Math.round(((existing.queries[foldedQuery] ?? 0) + weight) * 100) / 100;
      const queryKeys = Object.keys(existing.queries);
      if (queryKeys.length > MAX_QUERIES_PER_ITEM) {
        queryKeys.sort((a, b) => (existing.queries[b] ?? 0) - (existing.queries[a] ?? 0));
        const trimmed: Record<string, number> = {};
        for (const qk of queryKeys.slice(0, MAX_QUERIES_PER_ITEM)) {
          trimmed[qk] = existing.queries[qk];
        }
        existing.queries = trimmed;
      }
    }
    this.store.items[key] = existing;
  }

  private bumpArtist(artistKey: string, weight: number, now: number): void {
    const a = this.store.artists[artistKey] ?? { count: 0, lastUsed: now };
    a.count = Math.round((a.count + weight) * 100) / 100;
    a.lastUsed = now;
    this.store.artists[artistKey] = a;
  }

  private pruneIfNeeded(now: number): void {
    const itemEntries = Object.entries(this.store.items);
    if (itemEntries.length > MAX_TRACKED_ITEMS) {
      itemEntries.sort(
        (a, b) =>
          b[1].count * recencyDecay(b[1].lastUsed, now) -
          a[1].count * recencyDecay(a[1].lastUsed, now),
      );
      this.store.items = Object.fromEntries(itemEntries.slice(0, MAX_TRACKED_ITEMS));
    }

    const artistEntries = Object.entries(this.store.artists);
    if (artistEntries.length > MAX_TRACKED_ARTISTS) {
      artistEntries.sort(
        (a, b) =>
          b[1].count * recencyDecay(b[1].lastUsed, now) -
          a[1].count * recencyDecay(a[1].lastUsed, now),
      );
      this.store.artists = Object.fromEntries(artistEntries.slice(0, MAX_TRACKED_ARTISTS));
    }
  }

  private persist(): void {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(this.store));
    } catch {
      // Ignore quota / unavailable storage.
    }
  }
}