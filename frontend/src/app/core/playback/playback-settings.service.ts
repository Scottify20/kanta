import { Injectable, inject, signal } from '@angular/core';
import { Subject, catchError, debounceTime, EMPTY, switchMap } from 'rxjs';
import {
  AnnouncementIntroMode,
  PitchGuideMode,
  ScoringDifficulty,
  SettingsService,
  UiDefaults,
} from '../api/settings.service';

export type VocalTimbreMode = 'match' | 'original' | 'deeper' | 'brighter' | 'custom';

export const MIN_VOCAL_FORMANT_SEMITONES = -4;
export const MAX_VOCAL_FORMANT_SEMITONES = 4;

const STORAGE_KEY = 'kanta.playbackSettings.v1';

interface StoredPlaybackSettings {
  announcementEnabled: boolean;
  announcementDurationMs: number;
  announcementIntroMode: AnnouncementIntroMode;
  announcementIntroThresholdSec: number;
  announcementShowSingers: boolean;
  upNextLeadSeconds: number;
  vocalTimbreMode: VocalTimbreMode;
  vocalFormantSemitones: number;
  midiAutoLevelEnabled: boolean;
  autoReflowMidiLyrics: boolean;
  autoFetchMissingMetadata: boolean;
  pitchGuideMode: PitchGuideMode;
  pitchGuideScale: number;
  pitchGuideShowWords: boolean;
  pitchGuideFocusMode: boolean;
  scoringEnabled: boolean;
  scoringDifficulty: ScoringDifficulty;
  scoringStrictUnison: boolean;
  scoringRecapAutoDismissSec: number;
}

const PITCH_GUIDE_MODE_KEY = 'kanta.pitchGuideMode';
const PITCH_GUIDE_CYCLE_ORDER: readonly PitchGuideMode[] = ['ribbon', 'dot', 'practice', 'off'];

function isValidPitchGuideMode(value: unknown): value is PitchGuideMode {
  return value === 'off' || value === 'ribbon' || value === 'dot' || value === 'practice';
}

function isValidScoringDifficulty(value: unknown): value is ScoringDifficulty {
  return value === 'casual' || value === 'standard' || value === 'studio';
}

const DEFAULTS: StoredPlaybackSettings = {
  announcementEnabled: true,
  announcementDurationMs: 5000,
  announcementIntroMode: 'smart',
  announcementIntroThresholdSec: 10,
  announcementShowSingers: true,
  upNextLeadSeconds: 18,
  vocalTimbreMode: 'match',
  vocalFormantSemitones: 0,
  midiAutoLevelEnabled: true,
  autoReflowMidiLyrics: true,
  autoFetchMissingMetadata: true,
  pitchGuideMode: 'ribbon',
  pitchGuideScale: 1,
  pitchGuideShowWords: true,
  pitchGuideFocusMode: false,
  scoringEnabled: false,
  scoringDifficulty: 'casual',
  scoringStrictUnison: false,
  scoringRecapAutoDismissSec: 9,
};

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min;
}

function clampFormant(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(
    MIN_VOCAL_FORMANT_SEMITONES,
    Math.min(MAX_VOCAL_FORMANT_SEMITONES, value),
  );
  return Math.round(clamped * 2) / 2;
}

function isValidTimbreMode(value: unknown): value is VocalTimbreMode {
  return (
    value === 'match' ||
    value === 'original' ||
    value === 'deeper' ||
    value === 'brighter' ||
    value === 'custom'
  );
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
      vocalTimbreMode: isValidTimbreMode(parsed.vocalTimbreMode)
        ? parsed.vocalTimbreMode
        : DEFAULTS.vocalTimbreMode,
      vocalFormantSemitones: clampFormant(
        Number(parsed.vocalFormantSemitones ?? DEFAULTS.vocalFormantSemitones),
      ),
      midiAutoLevelEnabled:
        typeof parsed.midiAutoLevelEnabled === 'boolean'
          ? parsed.midiAutoLevelEnabled
          : DEFAULTS.midiAutoLevelEnabled,
      autoReflowMidiLyrics:
        typeof parsed.autoReflowMidiLyrics === 'boolean'
          ? parsed.autoReflowMidiLyrics
          : DEFAULTS.autoReflowMidiLyrics,
      autoFetchMissingMetadata:
        typeof parsed.autoFetchMissingMetadata === 'boolean'
          ? parsed.autoFetchMissingMetadata
          : DEFAULTS.autoFetchMissingMetadata,
      pitchGuideMode: isValidPitchGuideMode(parsed.pitchGuideMode)
        ? parsed.pitchGuideMode
        : (() => {
            const seeded = globalThis.localStorage?.getItem(PITCH_GUIDE_MODE_KEY);
            return isValidPitchGuideMode(seeded) ? seeded : DEFAULTS.pitchGuideMode;
          })(),
      pitchGuideScale:
        Math.round(clamp(Number(parsed.pitchGuideScale ?? DEFAULTS.pitchGuideScale), 0.8, 1.6) * 10) /
        10,
      pitchGuideShowWords:
        typeof parsed.pitchGuideShowWords === 'boolean'
          ? parsed.pitchGuideShowWords
          : DEFAULTS.pitchGuideShowWords,
      pitchGuideFocusMode:
        typeof parsed.pitchGuideFocusMode === 'boolean'
          ? parsed.pitchGuideFocusMode
          : DEFAULTS.pitchGuideFocusMode,
      scoringEnabled:
        typeof parsed.scoringEnabled === 'boolean'
          ? parsed.scoringEnabled
          : DEFAULTS.scoringEnabled,
      scoringDifficulty: isValidScoringDifficulty(parsed.scoringDifficulty)
        ? parsed.scoringDifficulty
        : DEFAULTS.scoringDifficulty,
      scoringStrictUnison:
        typeof parsed.scoringStrictUnison === 'boolean'
          ? parsed.scoringStrictUnison
          : DEFAULTS.scoringStrictUnison,
      scoringRecapAutoDismissSec: clamp(
        Math.round(Number(parsed.scoringRecapAutoDismissSec ?? DEFAULTS.scoringRecapAutoDismissSec)),
        0,
        15,
      ),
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
  readonly vocalFormantSemitones = signal(this.initial.vocalFormantSemitones);
  readonly midiAutoLevelEnabled = signal(this.initial.midiAutoLevelEnabled);
  readonly autoReflowMidiLyrics = signal(this.initial.autoReflowMidiLyrics);
  readonly autoFetchMissingMetadata = signal(this.initial.autoFetchMissingMetadata);
  readonly pitchGuideMode = signal<PitchGuideMode>(this.initial.pitchGuideMode);
  readonly pitchGuideScale = signal<number>(this.initial.pitchGuideScale);
  readonly pitchGuideShowWords = signal<boolean>(this.initial.pitchGuideShowWords);
  readonly pitchGuideFocusMode = signal<boolean>(this.initial.pitchGuideFocusMode);
  readonly scoringEnabled = signal<boolean>(this.initial.scoringEnabled);
  readonly scoringDifficulty = signal<ScoringDifficulty>(this.initial.scoringDifficulty);
  readonly scoringStrictUnison = signal<boolean>(this.initial.scoringStrictUnison);
  readonly scoringRecapAutoDismissSec = signal<number>(this.initial.scoringRecapAutoDismissSec);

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
    if (isValidTimbreMode(ui.vocal_timbre_mode)) {
      this.vocalTimbreMode.set(ui.vocal_timbre_mode);
    }
    if (typeof ui.vocal_formant_semitones === 'number') {
      this.vocalFormantSemitones.set(clampFormant(ui.vocal_formant_semitones));
    }
    if (typeof ui.midi_auto_level_enabled === 'boolean') {
      this.midiAutoLevelEnabled.set(ui.midi_auto_level_enabled);
    }
    if (typeof ui.auto_reflow_midi_lyrics === 'boolean') {
      this.autoReflowMidiLyrics.set(ui.auto_reflow_midi_lyrics);
    }
    if (typeof ui.auto_fetch_missing_metadata === 'boolean') {
      this.autoFetchMissingMetadata.set(ui.auto_fetch_missing_metadata);
    }
    if (isValidPitchGuideMode(ui.pitch_guide_mode)) {
      this.pitchGuideMode.set(ui.pitch_guide_mode);
    }
    if (typeof ui.scoring_enabled === 'boolean') {
      this.scoringEnabled.set(ui.scoring_enabled);
    }
    if (isValidScoringDifficulty(ui.scoring_difficulty)) {
      this.scoringDifficulty.set(ui.scoring_difficulty);
    }
    if (typeof ui.scoring_strict_unison === 'boolean') {
      this.scoringStrictUnison.set(ui.scoring_strict_unison);
    }
    if (typeof ui.scoring_recap_auto_dismiss_sec === 'number') {
      this.scoringRecapAutoDismissSec.set(
        clamp(Math.round(ui.scoring_recap_auto_dismiss_sec), 0, 15),
      );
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
    this.queueSync({ vocal_timbre_mode: mode });
  }

  setVocalFormantSemitones(semitones: number, switchToCustom = true): void {
    const clamped = clampFormant(semitones);
    this.vocalFormantSemitones.set(clamped);
    if (switchToCustom) {
      this.vocalTimbreMode.set('custom');
      this.persistLocal();
      this.queueSync({
        vocal_timbre_mode: 'custom',
        vocal_formant_semitones: clamped,
      });
      return;
    }
    this.persistLocal();
    this.queueSync({ vocal_formant_semitones: clamped });
  }

  setMidiAutoLevelEnabled(enabled: boolean): void {
    this.midiAutoLevelEnabled.set(enabled);
    this.persistLocal();
    this.queueSync({ midi_auto_level_enabled: enabled });
  }

  setAutoReflowMidiLyrics(enabled: boolean): void {
    this.autoReflowMidiLyrics.set(enabled);
    this.persistLocal();
    this.queueSync({ auto_reflow_midi_lyrics: enabled });
  }

  setAutoFetchMissingMetadata(enabled: boolean): void {
    this.autoFetchMissingMetadata.set(enabled);
    this.persistLocal();
    this.queueSync({ auto_fetch_missing_metadata: enabled });
  }

  setPitchGuideMode(mode: PitchGuideMode): void {
    if (!isValidPitchGuideMode(mode)) return;
    this.pitchGuideMode.set(mode);
    this.persistLocal();
    this.queueSync({ pitch_guide_mode: mode });
  }

  cyclePitchGuideMode(): PitchGuideMode {
    const idx = PITCH_GUIDE_CYCLE_ORDER.indexOf(this.pitchGuideMode());
    const next = PITCH_GUIDE_CYCLE_ORDER[(idx + 1) % PITCH_GUIDE_CYCLE_ORDER.length];
    this.setPitchGuideMode(next);
    return next;
  }

  setPitchGuideScale(scale: number): void {
    const next = Math.round(clamp(scale, 0.8, 1.6) * 10) / 10;
    this.pitchGuideScale.set(next);
    this.persistLocal();
  }

  setPitchGuideShowWords(show: boolean): void {
    this.pitchGuideShowWords.set(Boolean(show));
    this.persistLocal();
  }

  setPitchGuideFocusMode(focus: boolean): void {
    this.pitchGuideFocusMode.set(Boolean(focus));
    this.persistLocal();
  }

  setScoringEnabled(enabled: boolean): void {
    this.scoringEnabled.set(enabled);
    this.persistLocal();
    this.queueSync({ scoring_enabled: enabled });
  }

  setScoringDifficulty(difficulty: ScoringDifficulty): void {
    if (!isValidScoringDifficulty(difficulty)) return;
    this.scoringDifficulty.set(difficulty);
    this.persistLocal();
    this.queueSync({ scoring_difficulty: difficulty });
  }

  setScoringStrictUnison(strict: boolean): void {
    this.scoringStrictUnison.set(strict);
    this.persistLocal();
    this.queueSync({ scoring_strict_unison: strict });
  }

  setScoringRecapAutoDismissSec(seconds: number): void {
    const clamped = clamp(Math.round(seconds), 0, 15);
    this.scoringRecapAutoDismissSec.set(clamped);
    this.persistLocal();
    this.queueSync({ scoring_recap_auto_dismiss_sec: clamped });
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
        vocalFormantSemitones: this.vocalFormantSemitones(),
        midiAutoLevelEnabled: this.midiAutoLevelEnabled(),
        autoReflowMidiLyrics: this.autoReflowMidiLyrics(),
        autoFetchMissingMetadata: this.autoFetchMissingMetadata(),
        pitchGuideMode: this.pitchGuideMode(),
        pitchGuideScale: this.pitchGuideScale(),
        pitchGuideShowWords: this.pitchGuideShowWords(),
        pitchGuideFocusMode: this.pitchGuideFocusMode(),
        scoringEnabled: this.scoringEnabled(),
        scoringDifficulty: this.scoringDifficulty(),
        scoringStrictUnison: this.scoringStrictUnison(),
        scoringRecapAutoDismissSec: this.scoringRecapAutoDismissSec(),
      };
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(snapshot));
      globalThis.localStorage?.setItem(PITCH_GUIDE_MODE_KEY, snapshot.pitchGuideMode);
    } catch {
      // Ignore unavailable storage.
    }
  }
}