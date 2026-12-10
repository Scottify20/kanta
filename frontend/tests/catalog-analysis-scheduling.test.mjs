import '@angular/compiler';
import { signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { CatalogService } from '../src/app/core/catalog/catalog.service.ts';

const makeSong = (title) => ({
  artist: 'Artist',
  album: 'Album',
  title,
  stems: [{ name: `${title} (Vocals).mp3`, url: '/vocals' }],
  lyrics: [],
  covers: [],
  master: null,
});

describe('catalog vocal-range analysis scheduling', () => {
  it('runs only one background analysis request at a time', async () => {
    let finishFirst;
    const firstResult = new Promise((resolve) => { finishFirst = resolve; });
    const first = makeSong('First');
    const second = makeSong('Second');
    const songsService = {
      analyzeSongVocalRange: vi.fn()
        .mockReturnValueOnce(firstResult)
        .mockResolvedValueOnce(second),
    };
    const catalog = Object.create(CatalogService.prototype);
    catalog.songsService = songsService;
    catalog.songs = signal([first, second]);
    catalog.pagedMode = signal(false);
    catalog.vocalRangeRequests = new Map();
    catalog.vocalRangeAnalysisQueue = Promise.resolve();
    catalog.toast = { error: vi.fn() };

    const firstRequest = catalog.requestVocalRangeAnalysis(first);
    const secondRequest = catalog.requestVocalRangeAnalysis(second);
    await Promise.resolve();
    expect(songsService.analyzeSongVocalRange).toHaveBeenCalledTimes(1);

    finishFirst(first);
    await Promise.all([firstRequest, secondRequest]);

    expect(songsService.analyzeSongVocalRange).toHaveBeenCalledTimes(2);
  });
});
