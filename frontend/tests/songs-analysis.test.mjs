import '@angular/compiler';
import { signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { of } from 'rxjs';
import { Subject } from 'rxjs';
import { SongsService } from '../src/app/core/api/songs.service.ts';
import { AudioPlayerService } from '../src/app/core/audio/audio-player.service.ts';
import { VoiceFxEngineService } from '../src/app/core/audio/voice-fx-engine.service.ts';
import { LayoutService } from '../src/app/core/shell/layout.service.ts';

const song = {
  artist: 'Artist',
  album: 'Album',
  title: 'Title',
  stems: [{ name: 'Title (Vocals).mp3', url: '/vocals' }],
  lyrics: [],
  covers: [],
  master: null,
};

function serviceWithHttp(http) {
  const service = Object.create(SongsService.prototype);
  service.http = http;
  service.vocalRangeRequests = new Map();
  service.vocalRangeAttempts = new Set();
  service.currentSong = signal(song);
  return service;
}

describe('song vocal and batch analysis requests', () => {
  it('forces vocal range re-analysis even when a result and prior attempt exist', async () => {
    const updated = { ...song, display_title: 'Title', vocal_min_hz: 110, vocal_max_hz: 220 };
    const http = { post: vi.fn(() => of({ song: updated })) };
    const service = serviceWithHttp(http);
    service.vocalRangeAttempts.add('Artist\u0000Album\u0000Title');

    await expect(service.analyzeSongVocalRange({
      ...song,
      vocal_min_hz: 100,
      vocal_max_hz: 200,
    }, true)).resolves.toEqual(updated);

    expect(http.post).toHaveBeenCalledWith(
      expect.stringContaining('/vocal-range/analyze'),
      { vocal_range: true, replaygain: false },
    );
  });

  it('uses the batch start, task status, and cancellation endpoints with their expected payloads', () => {
    const http = {
      post: vi.fn(() => of({ task_id: 'task-1', status: 'pending' })),
      get: vi.fn(() => of({ task_id: 'task-1', status: 'processing', progress: 10, step: 'Analyzing' })),
    };
    const service = serviceWithHttp(http);
    const options = {
      vocal_range: true,
      musical_key: false,
      bpm: false,
      replaygain: true,
      missing_only: false,
    };

    service.startLibraryReanalysis(options).subscribe();
    service.getAnalysisTaskStatus('task-1').subscribe();
    service.cancelAnalysisTask('task-1').subscribe();

    expect(http.post).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('/api/songs/reanalyze'),
      options,
    );
    expect(http.get).toHaveBeenCalledWith(expect.stringContaining('/api/status/task-1'));
    expect(http.post).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('/api/cancel/task-1'),
      {},
    );
  });

  it('forwards source_scope on batch analysis, lyrics, and metadata requests', () => {
    const http = {
      post: vi.fn(() => of({ task_id: 'task-2', status: 'pending' })),
    };
    const service = serviceWithHttp(http);

    service.startLibraryReanalysis({
      vocal_range: true,
      musical_key: true,
      bpm: false,
      replaygain: false,
      missing_only: true,
      source_scope: 'studio',
    }).subscribe();
    service.startBatchLyrics({ scope: 'upgrade', source_scope: 'studio' }).subscribe();
    service.startBatchMetadata({
      fields: ['cover'],
      conflict_policy: 'missing_only',
      dry_run: true,
      source_scope: 'studio',
    }).subscribe();

    expect(http.post).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('/api/songs/reanalyze'),
      expect.objectContaining({ source_scope: 'studio' }),
    );
    expect(http.post).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('/api/batch/lyrics'),
      expect.objectContaining({ source_scope: 'studio' }),
    );
    expect(http.post).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('/api/batch/metadata'),
      expect.objectContaining({ source_scope: 'studio' }),
    );
  });

  it('returns upgrade_already_queued metadata from analyzeSongAudioDetailed', async () => {
    const updated = { ...song, display_title: 'Title' };
    const http = {
      post: vi.fn(() =>
        of({
          song: updated,
          upgrade_queued: true,
          upgrade_already_queued: true,
          upgrade_task_id: 'dup-1',
        }),
      ),
    };
    const service = serviceWithHttp(http);

    const res = await service.analyzeSongAudioDetailed(song, {
      vocal_range: false,
      save_karaoke_stems: true,
    });

    expect(res.upgrade_queued).toBe(true);
    expect(res.upgrade_already_queued).toBe(true);
    expect(res.upgrade_task_id).toBe('dup-1');
    expect(res.song).toEqual(updated);
  });

  it('routes LayoutService.openQueue(pin, tab) to the requested queue tab', () => {
    const layout = Object.create(LayoutService.prototype);
    layout.sidebarOpen = signal(true);
    layout.queuePinned = signal(false);
    layout.queueHovered = signal(false);
    layout.queueTabRequest$ = new Subject();
    const seen = [];
    layout.queueTabRequest$.subscribe((tab) => seen.push(tab));

    layout.openQueue(true, 'processing');

    expect(layout.sidebarOpen()).toBe(false);
    expect(layout.queuePinned()).toBe(true);
    expect(seen).toEqual(['processing']);
  });

  it('applies live ReplayGain updates via AudioPlayerService.updateReplayGainInfo', () => {
    const player = Object.create(AudioPlayerService.prototype);
    const setReplayGainInfo = vi.fn();
    const applyReplayGain = vi.fn();
    player.stems = { setReplayGainInfo };
    player.activeReplayGainInfo = signal(null);
    player.registeredStemSources = { vocals: '/v', instrumental: '/i' };
    player.playbackMode = signal('audio');
    Object.defineProperty(player, 'hasStems', { get: () => true });
    player.applyReplayGain = applyReplayGain;

    const info = { trackGain: -6.5, trackPeak: 0.92, albumGain: null, albumPeak: null };
    player.updateReplayGainInfo(info);

    expect(setReplayGainInfo).toHaveBeenCalledWith(info);
    expect(player.activeReplayGainInfo()).toEqual(info);
    expect(player.registeredStemSources.replayGain).toEqual(info);
    expect(applyReplayGain).toHaveBeenCalledWith(false);
  });

  it('invalidates and reloads active vocal profile via VoiceFxEngineService.invalidateSongProfile', () => {
    const engine = Object.create(VoiceFxEngineService.prototype);
    const key = 'Artist\u0000Album\u0000Title';
    const activeSong = { artist: 'Artist', album: 'Album', title: 'Title', has_vocal_profile: true };
    engine.profileCache = new Map([[key, { schema_version: 3 }]]);
    engine.loadedProfileKey = key;
    engine.lastProfilePosMs = 1234;
    engine.songsService = { currentSong: signal(activeSong) };
    const loadSongProfile = vi.fn(() => Promise.resolve());
    engine.loadSongProfile = loadSongProfile;

    engine.invalidateSongProfile(activeSong, true);

    expect(engine.profileCache.has(key)).toBe(false);
    expect(engine.loadedProfileKey).toBeNull();
    expect(engine.lastProfilePosMs).toBe(-1);
    expect(loadSongProfile).toHaveBeenCalledWith(activeSong);
  });
});
