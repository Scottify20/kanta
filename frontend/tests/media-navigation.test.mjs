import '@angular/compiler';
import { createEnvironmentInjector, Injector, runInInjectionContext, signal } from '@angular/core';
import { of, Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TEST_SCHEDULER_PROVIDER } from './_test-helpers.mjs';
import { AudioPlayerService } from '../src/app/core/audio/audio-player.service.ts';
import { MidiKaraokePlayerService } from '../src/app/core/audio/midi-karaoke-player.service.ts';
import { PlaybackSettingsService } from '../src/app/core/playback/playback-settings.service.ts';
import { SettingsService } from '../src/app/core/api/settings.service.ts';
import { PlayerControllerService } from '../src/app/features/player/data-access/player-controller.service.ts';

const injectors = [];

function createAudioPlayer() {
  const injector = createEnvironmentInjector(
    [
      TEST_SCHEDULER_PROVIDER,
      {
        provide: PlaybackSettingsService,
        useValue: {
          registerUiDefaultsApplier: vi.fn(),
          syncUiDefaults: vi.fn(),
          midiAutoLevelEnabled: signal(true),
        },
      },
      { provide: SettingsService, useValue: { updateUiSettings: vi.fn(() => of({})) } },
      {
        provide: MidiKaraokePlayerService,
        useValue: {
          isLoading: signal(false),
          currentTime: signal(0),
          duration: signal(0),
          timeUpdated: new Subject(),
          durationUpdated: new Subject(),
          trackEnded: new Subject(),
          setAutoLevelEnabled: vi.fn(),
          setTempo: vi.fn(),
          setSemitoneShift: vi.fn(),
          release: vi.fn(),
        },
      },
    ],
    Injector.NULL,
  );
  injectors.push(injector);
  return runInInjectionContext(injector, () => new AudioPlayerService());
}

afterEach(() => {
  injectors.splice(0).forEach((inj) => inj.destroy());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('media session controls', () => {
  it('registers each action independently and forwards navigation', () => {
    const handlers = {};
    const setActionHandler = vi.fn((action, handler) => {
      if (action === 'nexttrack') throw new Error('Unsupported action');
      handlers[action] = handler;
    });
    vi.stubGlobal('navigator', { mediaSession: { setActionHandler } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const player = createAudioPlayer();
    const directions = [];
    const commands = [];
    player.trackNavigation.subscribe((direction) => directions.push(direction));
    player.playbackCommand.subscribe((cmd) => commands.push(cmd));

    handlers.play();
    handlers.pause();
    handlers.previoustrack();
    expect(setActionHandler.mock.calls.map(([action]) => action)).toEqual([
      'play',
      'pause',
      'stop',
      'nexttrack',
      'previoustrack',
      'seekbackward',
      'seekforward',
      'seekto',
    ]);
    expect(commands).toEqual(['play', 'pause']);
    expect(directions).toEqual(['previous']);
  });

  it('forwards next and previous when both are supported', () => {
    const handlers = {};
    vi.stubGlobal('navigator', {
      mediaSession: { setActionHandler: (action, handler) => { handlers[action] = handler; } },
    });
    const player = createAudioPlayer();
    const directions = [];
    player.trackNavigation.subscribe((direction) => directions.push(direction));
    handlers.nexttrack();
    handlers.previoustrack();
    expect(directions).toEqual(['next', 'previous']);
  });
});

describe('player controller queue navigation', () => {
  function makeController(items, index, seconds = 0) {
    const controller = Object.create(PlayerControllerService.prototype);
    controller.queueSnapshot = () => ({ karaoke_queue: items });
    controller.currentQueueIndex = () => index;
    controller.hasNext = () => {
      const playable = items.filter((item) => !['failed', 'cancelled', 'cancelling'].includes(item.status));
      const upcoming = playable[index < 0 ? 0 : index + 1];
      return !!upcoming && upcoming.status === 'completed';
    };
    controller.selectedManifest = () => ({ title: 'current' });
    controller.queueEndedAtStart = signal(false);
    controller.gate = {
      isInGatePhase: () => false,
      dismiss: vi.fn(),
      resetLeadInPadding: vi.fn(),
      cancel: vi.fn(),
    };
    controller.pitchScoring = {
      activeRecap: () => null,
      dismissRecap: vi.fn(),
    };
    controller.audioPlayer = {
      currentTime: () => seconds,
      seek: vi.fn(),
      pause: vi.fn(),
      transitioning: signal(false),
    };
    controller.playQueueItem = vi.fn().mockResolvedValue(undefined);
    return controller;
  }

  const completed = (id) => ({ task_id: id, status: 'completed', priority: 1 });

  it('moves to completed tracks and skips failed entries', async () => {
    const first = completed('1');
    const next = completed('2');
    const controller = makeController([first, { task_id: 'failed', status: 'failed', priority: 1 }, next], 0);
    await controller.playNext();
    expect(controller.playQueueItem).toHaveBeenCalledWith(next);

    const previous = makeController([first, next], 1);
    await previous.playPrevious();
    expect(previous.playQueueItem).toHaveBeenCalledWith(first);
  });

  it('restarts on previous after three seconds or at the start', async () => {
    for (const [index, time] of [[1, 4], [0, 0]]) {
      const controller = makeController([completed('1'), completed('2')], index, time);
      await controller.playPrevious();
      expect(controller.audioPlayer.seek).toHaveBeenCalledWith(0);
      expect(controller.playQueueItem).not.toHaveBeenCalled();
    }
  });

  it('waits for processing items and stops only at the end', async () => {
    const waiting = makeController([completed('1'), { task_id: '2', status: 'processing', priority: 1 }], 0);
    await waiting.playNext();
    expect(waiting.audioPlayer.pause).not.toHaveBeenCalled();
    expect(waiting.playQueueItem).not.toHaveBeenCalled();

    const end = makeController([completed('1')], 0);
    await end.playNext();
    expect(end.audioPlayer.pause).toHaveBeenCalledOnce();
    expect(end.audioPlayer.seek).toHaveBeenCalledWith(0);
    expect(end.queueEndedAtStart()).toBe(true);
  });
});
