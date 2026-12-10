import '@angular/compiler';
import { HttpClient } from '@angular/common/http';
import { createEnvironmentInjector, Injector, runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { of } from 'rxjs';
import { CatalogService } from '../src/app/core/catalog/catalog.service.ts';
import { SongsService } from '../src/app/core/api/songs.service.ts';

const song = {
  artist: 'Artist Name',
  album: 'Album Name',
  title: 'Track Name',
  display_title: 'Track Name',
  stems: [{ name: 'Track Name (Vocals).flac', url: '/vocals' }],
  lyrics: [],
  covers: [],
  master: null,
  vocal_min_hz: null,
  vocal_max_hz: null,
};

describe('on-demand vocal range analysis', () => {
  it('deduplicates requests and updates the current song manifest', async () => {
    const updated = { ...song, vocal_min_hz: 110, vocal_max_hz: 440 };
    const http = { post: vi.fn(() => of({ song: updated, vocal_range: { min_hz: 110, max_hz: 440 } })) };
    const injector = createEnvironmentInjector([
      { provide: HttpClient, useValue: http },
    ], Injector.NULL);
    const service = runInInjectionContext(injector, () => new SongsService());
    service.setNowPlaying(song, 'task');

    const first = service.analyzeSongVocalRange(song);
    const second = service.analyzeSongVocalRange(song);
    expect(await Promise.all([first, second])).toEqual([updated, updated]);
    expect(http.post).toHaveBeenCalledOnce();
    expect(http.post).toHaveBeenCalledWith(
      expect.stringContaining('/api/songs/Artist%20Name/Album%20Name/Track%20Name/vocal-range/analyze'),
      { vocal_range: true, replaygain: false },
    );
    expect(service.currentSong()).toEqual(updated);
    await expect(service.analyzeSongVocalRange(song)).resolves.toBeNull();
    expect(http.post).toHaveBeenCalledOnce();
    injector.destroy();
  });

  it('deduplicates catalog requests and refreshes the indexed song', async () => {
    const updated = { ...song, vocal_min_hz: 110, vocal_max_hz: 440 };
    let resolveAnalysis;
    const songsService = {
      analyzeSongVocalRange: vi.fn(() => new Promise((resolve) => { resolveAnalysis = resolve; })),
    };
    const catalog = Object.create(CatalogService.prototype);
    catalog.songs = signal([song]);
    catalog.pagedMode = signal(false);
    catalog.vocalRangeRequests = new Map();
    catalog.vocalRangeAnalysisQueue = Promise.resolve();
    catalog.songsService = songsService;
    catalog.toast = { error: vi.fn() };

    const first = catalog.requestVocalRangeAnalysis(song);
    const second = catalog.requestVocalRangeAnalysis(song);
    await Promise.resolve();
    expect(songsService.analyzeSongVocalRange).toHaveBeenCalledOnce();
    resolveAnalysis(updated);
    await Promise.all([first, second]);
    expect(catalog.songs()).toEqual([updated]);
    expect(catalog.toast.error).not.toHaveBeenCalled();
  });

  it('does not request analysis when a vocal stem is unavailable', async () => {
    const catalog = Object.create(CatalogService.prototype);
    catalog.songsService = { analyzeSongVocalRange: vi.fn() };
    catalog.pagedMode = signal(false);
    catalog.vocalRangeRequests = new Map();
    catalog.toast = { error: vi.fn() };

    await expect(catalog.requestVocalRangeAnalysis({ ...song, stems: [] })).resolves.toMatchObject({
      vocal_max_hz: null,
    });
    expect(catalog.songsService.analyzeSongVocalRange).not.toHaveBeenCalled();
  });
});
