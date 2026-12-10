import { Injectable, signal } from '@angular/core';

import type {
  SearchFilters,
  SearchHit,
  SearchKindFilter,
  SearchSourceFilter,
} from './catalog.service';

export type SearchLyricsFilter = 'all' | 'word' | 'duet' | 'word-duet';

interface CachedServerSearch {
  hits: SearchHit[];
  storedAt: number;
}

const SERVER_CACHE_MAX = 32;
const SERVER_CACHE_TTL_MS = 30_000;

/**
 * Syncs search query text, active filters, and the FTS5 result LRU cache across all
 * mounted `<app-search-bar>` instances (Player topbar & Catalog header) while each bar
 * keeps its own local focus/overlay state.
 */
@Injectable({ providedIn: 'root' })
export class SearchStateService {
  readonly query = signal('');
  readonly kindFilter = signal<SearchKindFilter>('all');
  readonly sourceFilter = signal<SearchSourceFilter>('all');
  readonly lyricsFilter = signal<SearchLyricsFilter>('all');
  readonly naturalFitOnly = signal(false);
  readonly languageFilter = signal<string>('all');

  private readonly serverCache = new Map<string, CachedServerSearch>();

  clearQuery(): void {
    this.query.set('');
  }

  resetFilters(): void {
    this.kindFilter.set('all');
    this.sourceFilter.set('all');
    this.lyricsFilter.set('all');
    this.naturalFitOnly.set(false);
    this.languageFilter.set('all');
  }

  clearAll(): void {
    this.query.set('');
    this.resetFilters();
  }

  buildServerCacheKey(q: string, filters: SearchFilters, catalogVersion: number): string {
    return [
      catalogVersion,
      q.toLowerCase(),
      filters.kind ?? 'all',
      filters.source ?? 'all',
      filters.wordSync ? '1' : '0',
      filters.duets ? '1' : '0',
      filters.naturalFit ? '1' : '0',
      filters.language ?? 'all',
      filters.singer?.id ?? '',
    ].join('\u0000');
  }

  getCachedServerHits(key: string): SearchHit[] | null {
    const entry = this.serverCache.get(key);
    if (!entry) return null;
    if (performance.now() - entry.storedAt >= SERVER_CACHE_TTL_MS) {
      this.serverCache.delete(key);
      return null;
    }
    return entry.hits;
  }

  storeServerHits(key: string, hits: SearchHit[]): void {
    this.serverCache.delete(key);
    this.serverCache.set(key, { hits, storedAt: performance.now() });
    while (this.serverCache.size > SERVER_CACHE_MAX) {
      const oldest = this.serverCache.keys().next().value;
      if (!oldest) break;
      this.serverCache.delete(oldest);
    }
  }
}