import '@angular/compiler';
import { HttpClient } from '@angular/common/http';
import { createEnvironmentInjector, Injector, runInInjectionContext, signal } from '@angular/core';
import { of } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TEST_SCHEDULER_PROVIDER } from './_test-helpers.mjs';
import { ArtistInfoService } from '../src/app/core/api/artist-info.service.ts';
import { PlaylistsService } from '../src/app/core/api/playlists.service.ts';
import { CatalogService } from '../src/app/core/catalog/catalog.service.ts';
import { ProcessingStatusService } from '../src/app/core/catalog/processing-status.service.ts';
import { QueueService } from '../src/app/core/catalog/queue.service.ts';
import { SearchHistoryService } from '../src/app/core/catalog/search-history.service.ts';
import { SettingsService } from '../src/app/core/api/settings.service.ts';
import { SongsService } from '../src/app/core/api/songs.service.ts';
import { ToastService } from '../src/app/core/shell/toast.service.ts';
import {
  genreEntries,
  SORT_MODES,
  sortSongsByVocalFit,
} from '../src/app/features/catalog/data-access/catalog-entries.ts';
import { splitMetadataValues } from '../src/app/shared/util/metadata-delimiters.ts';

const song = (artist, album, title, extra = {}) => ({
  artist,
  album,
  title,
  stems: [
    { name: `${title} (Vocals).mp3`, url: '/vocals' },
    { name: `${title} (Instrumental).mp3`, url: '/inst' },
  ],
  lyrics: [],
  covers: [],
  master: null,
  ...extra,
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('catalog entries, genres, and vocal-fit ranking', () => {
  it('offers genres as a catalog tab with expected sort modes', () => {
    expect(SORT_MODES.genres).toContain('most-songs');
    expect(SORT_MODES.songs).toContain('best-fit');
  });

  it('ranks vocal fits before reach and unanalyzed songs for the active singer', () => {
    const singer = {
      id: 'singer',
      name: 'Singer',
      voiceType: 'Tenor',
      minHz: 110,
      maxHz: 520,
      tessituraMinHz: 150,
      tessituraMaxHz: 400,
    };
    const natural = song('A', 'Al', 'Natural', { vocal_min_hz: 160, vocal_max_hz: 390 });
    const reach = song('A', 'Al', 'Reach', { vocal_min_hz: 200, vocal_max_hz: 850 });
    const unanalyzed = song('A', 'Al', 'Unanalyzed', { vocal_min_hz: null, vocal_max_hz: null });

    const sorted = sortSongsByVocalFit([unanalyzed, reach, natural], singer);
    expect(sorted.map((s) => s.title)).toEqual(['Natural', 'Reach', 'Unanalyzed']);
  });

  it('lists unique genres as openable entries containing their songs', () => {
    const a = song('A', 'Al', 'One', { genre: 'Rock / Pop' });
    const b = song('B', 'Al', 'Two', { genre: 'pop' });
    const entries = genreEntries([a, b], ['/', ',']);
    const pop = entries.find((e) => e.title.toLowerCase() === 'pop');
    const rock = entries.find((e) => e.title.toLowerCase() === 'rock');

    expect(pop?.songs).toHaveLength(2);
    expect(rock?.songs).toHaveLength(1);
  });

  it('splits genre tags by configured delimiters and ignores empty values', () => {
    expect(splitMetadataValues('Indie Rock; Dream Pop / , Shoegaze', [';', '/', ','])).toEqual([
      'Indie Rock',
      'Dream Pop',
      'Shoegaze',
    ]);
  });
});

describe('artist info caching', () => {
  it('requests and caches artist information by display name across source folders', async () => {
    const http = {
      get: vi.fn(() => of({ name: 'Artist', bio: 'Bio', photo_url: '/photo.jpg' })),
    };
    const injector = createEnvironmentInjector([{ provide: HttpClient, useValue: http }], Injector.NULL);
    const service = runInInjectionContext(injector, () => new ArtistInfoService());

    service.request('Artist', 'Folder A');
    service.request('Artist', 'Folder B');
    await Promise.resolve();
    await Promise.resolve();
    expect(service.info('Artist')).toEqual({ name: 'Artist', bio: 'Bio', photo_url: '/photo.jpg' });
    expect(http.get).toHaveBeenCalledOnce();
    injector.destroy();
  });
});

describe('catalog processing status & search ranking', () => {
  it('marks songs actively in the processing queue as unavailable even if stems exist', () => {
    const track = song('Artist', 'Album', 'Song');
    const queueSnapshot = {
      karaoke_queue: [],
      processing_queue: [
        { task_id: 't1', artist: 'Artist', album: 'Album', title: 'Song', status: 'processing', priority: 2 },
      ],
      current_task: null,
    };
    const injector = createEnvironmentInjector(
      [
        TEST_SCHEDULER_PROVIDER,
        { provide: QueueService, useValue: { queue$: of(queueSnapshot) } },
        { provide: CatalogService, useValue: { songs: signal([track]) } },
        { provide: ToastService, useValue: { info: vi.fn(), success: vi.fn(), error: vi.fn() } },
      ],
      Injector.NULL,
    );
    const status = runInInjectionContext(injector, () => new ProcessingStatusService());

    expect(status.isSongProcessing(track)).toBe(true);
    expect(status.isEntryUnavailable({
      key: 'song:Artist\u0000Album\u0000Song',
      kind: 'song',
      title: 'Song',
      subtitle: 'Artist',
      covers: [],
      songs: [track],
      added: 0,
      artist: 'Artist',
      album: 'Album',
      year: 0,
      duration: 0,
      count: 1,
    })).toBe(true);
    injector.destroy();
  });

  it('lists each delimited artist as its own collection in CatalogService', () => {
    const duet = song('Alice feat. Bob', 'Album', 'Collab', {
      display_artist: 'Alice feat. Bob',
    });
    const injector = createEnvironmentInjector(
      [
        TEST_SCHEDULER_PROVIDER,
        { provide: SongsService, useValue: {} },
        { provide: PlaylistsService, useValue: { playlists: signal([]), getPlaylists: vi.fn(() => of([])) } },
        { provide: ToastService, useValue: { error: vi.fn(), info: vi.fn() } },
        {
          provide: SettingsService,
          useValue: {
            artistDelimiters: signal(['feat.', '&']),
            genreDelimiters: signal([',', '/']),
            protectedNames: signal([]),
            getBootstrapSettings: vi.fn(() =>
              of({ artist_delimiters: ['feat.', '&'], genre_delimiters: [',', '/'] }),
            ),
            getSettings: vi.fn(() =>
              of({ artist_delimiters: ['feat.', '&'], genre_delimiters: [',', '/'] }),
            ),
            setProtectedNamesLocal: vi.fn(),
          },
        },
        { provide: SearchHistoryService, useValue: { record: vi.fn() } },
        { provide: QueueService, useValue: { queue$: of({ karaoke_queue: [], processing_queue: [], current_task: null }) } },
      ],
      Injector.NULL,
    );
    const catalog = runInInjectionContext(injector, () => new CatalogService());
    catalog.songs.set([duet]);

    const artistNames = catalog.artists().map((a) => a.displayArtist);
    expect(artistNames).toContain('Alice');
    expect(artistNames).toContain('Bob');
    injector.destroy();
  });
});
