import { Injectable, inject, signal } from '@angular/core';
import { Subject, catchError, debounceTime, EMPTY, switchMap } from 'rxjs';
import { AnnouncementIntroMode, SettingsService, UiDefaults } from './settings.service';

export type VocalTimbreMode = 'original' | 'deeper' | 'brighter';

const STORAGE_KEY = 'kanta.playbackSettings.v1';

interface StoredPlaybackSettings {
  announcementEnabled: boolean;
  announcementDurationMs: number;
  announcementIntroMode: AnnouncementIntroMode;
  announcementIntroThresholdSec: number;
  announcementShowSingers: boolean;
  upNextLeadSeconds: number;
  vocalTimbreMode: VocalTimbreMode;
}

const DEFAULTS: StoredPlaybackSettings = {
  announcementEnabled: true,
  announcementDurationMs: 5000,
  announcementIntroMode: 'smart',
  announcementIntroThresholdSec: 10,
  announcementShowSingers: true,
  upNextLeadSeconds: 18,
  vocalTimbreMode: 'original',
};

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min;
}

function readLocal(): StoredPlaybackSettings {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<StoredPlaybackSettings>;
    return {
      announcementEnabled:
        typeof parsed.announcementEnabled === 'boolean'
          ? parsed.announcementEnabled
          : DEFAULTS.announcementEnabled,
      announcementDurationMs: clamp(
        Number(parsed.announcementDurationMs ?? DEFAULTS.announcementDurationMs),
        1500,
        12000,
      ),
      announcementIntroMode:
        parsed.announcementIntroMode === 'immediate' || parsed.announcementIntroMode === 'wait'
          ? parsed.announcementIntroMode
          : 'smart',
      announcementIntroThresholdSec: clamp(
        Number(parsed.announcementIntroThresholdSec ?? DEFAULTS.announcementIntroThresholdSec),
        3,
        30,
      ),
      announcementShowSingers:
        typeof parsed.announcementShowSingers === 'boolean'
          ? parsed.announcementShowSingers
          : DEFAULTS.announcementShowSingers,
      upNextLeadSeconds: clamp(
        Number(parsed.upNextLeadSeconds ?? DEFAULTS.upNextLeadSeconds),
        0,
        45,
      ),
      vocalTimbreMode:
        parsed.vocalTimbreMode === 'deeper' || parsed.vocalTimbreMode === 'brighter'
          ? parsed.vocalTimbreMode
          : 'original',
    };
  } catch {
    return { ...DEFAULTS };
  }
}

@Injectable({ providedIn: 'root' })
export class PlaybackSettingsService {
  private readonly settingsService = inject(SettingsService);
  private readonly initial = readLocal();

  readonly announcementEnabled = signal(this.initial.announcementEnabled);
  readonly announcementDurationMs = signal(this.initial.announcementDurationMs);
  readonly announcementIntroMode = signal<AnnouncementIntroMode>(
    this.initial.announcementIntroMode,
  );
  readonly announcementIntroThresholdSec = signal(this.initial.announcementIntroThresholdSec);
  readonly announcementShowSingers = signal(this.initial.announcementShowSingers);
  readonly upNextLeadSeconds = signal(this.initial.upNextLeadSeconds);
  readonly vocalTimbreMode = signal<VocalTimbreMode>(this.initial.vocalTimbreMode);

  private pendingPatch: UiDefaults = {};
  private readonly syncRequests = new Subject<void>();

  constructor() {
    this.syncRequests
      .pipe(
        debounceTime(350),
        switchMap(() => {
          const payload = { ...this.pendingPatch };
          this.pendingPatch = {};
          if (!Object.keys(payload).length) return EMPTY;
          return this.settingsService.patchUiSettings(payload).pipe(catchError(() => EMPTY));
        }),
      )
      .subscribe();
  }

  hydrateFromBackend(ui?: UiDefaults | null): void {
    if (!ui) return;
    if (typeof ui.announcement_enabled === 'boolean') {
      this.announcementEnabled.set(ui.announcement_enabled);
    }
    if (typeof ui.announcement_duration_ms === 'number') {
      this.announcementDurationMs.set(clamp(Math.round(ui.announcement_duration_ms), 1500, 12000));
    }
    if (
      ui.announcement_intro_mode === 'smart' ||
      ui.announcement_intro_mode === 'immediate' ||
      ui.announcement_intro_mode === 'wait'
    ) {
      this.announcementIntroMode.set(ui.announcement_intro_mode);
    }
    if (typeof ui.announcement_intro_threshold_sec === 'number') {
      this.announcementIntroThresholdSec.set(
        clamp(Math.round(ui.announcement_intro_threshold_sec), 3, 30),
      );
    }
    if (typeof ui.announcement_show_singers === 'boolean') {
      this.announcementShowSingers.set(ui.announcement_show_singers);
    }
    if (typeof ui.up_next_lead_seconds === 'number') {
      this.upNextLeadSeconds.set(clamp(Math.round(ui.up_next_lead_seconds), 0, 45));
    }
    this.persistLocal();
  }

  setAnnouncementEnabled(enabled: boolean): void {
    this.announcementEnabled.set(enabled);
    this.persistLocal();
    this.queueSync({ announcement_enabled: enabled });
  }

  setAnnouncementDurationMs(ms: number): void {
    const clamped = clamp(Math.round(ms), 1500, 12000);
    this.announcementDurationMs.set(clamped);
    this.persistLocal();
    this.queueSync({ announcement_duration_ms: clamped });
  }

  setAnnouncementIntroMode(mode: AnnouncementIntroMode): void {
    this.announcementIntroMode.set(mode);
    this.persistLocal();
    this.queueSync({ announcement_intro_mode: mode });
  }

  setAnnouncementIntroThresholdSec(seconds: number): void {
    const clamped = clamp(Math.round(seconds), 3, 30);
    this.announcementIntroThresholdSec.set(clamped);
    this.persistLocal();
    this.queueSync({ announcement_intro_threshold_sec: clamped });
  }

  setAnnouncementShowSingers(show: boolean): void {
    this.announcementShowSingers.set(show);
    this.persistLocal();
    this.queueSync({ announcement_show_singers: show });
  }

  setUpNextLeadSeconds(seconds: number): void {
    const clamped = clamp(Math.round(seconds), 0, 45);
    this.upNextLeadSeconds.set(clamped);
    this.persistLocal();
    this.queueSync({ up_next_lead_seconds: clamped });
  }

  setVocalTimbreMode(mode: VocalTimbreMode): void {
    this.vocalTimbreMode.set(mode);
    this.persistLocal();
  }

  private queueSync(patch: UiDefaults): void {
    this.pendingPatch = { ...this.pendingPatch, ...patch };
    this.syncRequests.next();
  }

  private persistLocal(): void {
    try {
      const snapshot: StoredPlaybackSettings = {
        announcementEnabled: this.announcementEnabled(),
        announcementDurationMs: this.announcementDurationMs(),
        announcementIntroMode: this.announcementIntroMode(),
        announcementIntroThresholdSec: this.announcementIntroThresholdSec(),
        announcementShowSingers: this.announcementShowSingers(),
        upNextLeadSeconds: this.upNextLeadSeconds(),
        vocalTimbreMode: this.vocalTimbreMode(),
      };
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      // Ignore unavailable storage.
    }
  }
}