import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import { API_URL } from '../api/api-config';
import { AudioPlayerService, PlaybackSourceMode } from './audio-player.service';
import { MicPitchService } from './mic-pitch.service';
import {
  MIDI_GUIDE_PROGRAM_OPTIONS,
  MidiKaraokePlayerService,
} from './midi-karaoke-player.service';
import type { MelodyGuide, MelodyGuideNote, SongManifest } from '../api/songs.service';

export type MelodyGuideMode = 'off' | 'manual' | 'auto';

const MELODY_MODE_KEY = 'kanta.melodyGuide.mode';
const MELODY_VOLUME_KEY = 'kanta.volume.melodyGuide';
const MELODY_PROGRAM_KEY = 'kanta.melodyGuide.sfProgram';
const MELODY_RESUME_DELAY_KEY = 'kanta.melodyGuide.autoResumeDelaySec';
const MELODY_DUCK_FLOOR_KEY = 'kanta.melodyGuide.autoDuckFloor';

const DEFAULT_AUTO_GUIDE_PROGRAM = 4; // Electric Piano fallback when MIDI program is unspecified
const SCHEDULER_INTERVAL_MS = 16;
const SEEK_JUMP_THRESHOLD_S = 0.22;
const MAX_CACHED_GUIDES = 8;

/** Smooth envelope timings so Auto Guide Melody ducks quickly and returns gently without choppiness. */
const DUCK_ATTACK_MS = 90;
const DUCK_RELEASE_MS = 450;

interface PreparedNote {
  start_ms: number;
  end_ms: number;
  midi: number;
  velocity: number;
}

interface SoundingNote {
  midiPlayed: number;
  endMediaMs: number;
}

const storage = {
  get: (key: string): string | null => {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  set: (key: string, value: string): void => {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // storage unavailable
    }
  },
};

function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  const raw = storage.get(key);
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function readStoredMode(initialVolume: number): MelodyGuideMode {
  const raw = storage.get(MELODY_MODE_KEY);
  if (raw === 'off' || raw === 'manual' || raw === 'auto') return raw;
  return initialVolume > 0.005 ? 'manual' : 'off';
}

function readStoredProgram(): number | null {
  const raw = storage.get(MELODY_PROGRAM_KEY);
  if (!raw || raw === 'auto') return null;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && MIDI_GUIDE_PROGRAM_OPTIONS.some((i) => i.program === parsed)) {
    return parsed;
  }
  return null;
}

function buildPreparedNotes(guide: MelodyGuide | null): PreparedNote[] {
  if (!guide || !Array.isArray(guide.notes) || guide.notes.length === 0) return [];
  const raw = guide.notes.filter((n) => n.role !== 1);
  if (raw.length === 0) return [];

  const prepared: PreparedNote[] = [];
  for (const n of raw as MelodyGuideNote[]) {
    if (n.end_ms - n.start_ms < 25) continue;
    prepared.push({
      start_ms: n.start_ms,
      end_ms: n.end_ms,
      midi: Math.round(n.midi),
      velocity: Math.max(0.25, Math.min(1, n.velocity ?? 0.82)),
    });
  }
  return prepared;
}

@Injectable({ providedIn: 'root' })
export class MelodyGuideSynthService {
  private readonly audioPlayer = inject(AudioPlayerService);
  private readonly midiPlayer = inject(MidiKaraokePlayerService);
  private readonly micPitch = inject(MicPitchService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly initialVolume = readStoredNumber(MELODY_VOLUME_KEY, 0, 0, 1);

  readonly instruments = MIDI_GUIDE_PROGRAM_OPTIONS;
  readonly guide = signal<MelodyGuide | null>(null);
  readonly hasGuide = signal(false);
  readonly canSynthesize = computed(
    () => this.hasGuide() && this.audioPlayer.playbackMode() === 'audio',
  );
  readonly loading = signal(false);

  readonly mode = signal<MelodyGuideMode>(readStoredMode(this.initialVolume));
  /** Continuous silence required before Auto Guide Melody fades back in (default 2.0 s). */
  readonly autoResumeDelaySec = signal(readStoredNumber(MELODY_RESUME_DELAY_KEY, 2.0, 0.5, 5.0));
  /** Residual guide floor while singing (default 12% soft cue instead of jarring hard cut to 0%). */
  readonly autoDuckFloor = signal(readStoredNumber(MELODY_DUCK_FLOOR_KEY, 0.12, 0, 0.4));

  /** Live vocal activity signal from MicPitchService. */
  readonly singerDetected = this.micPitch.isSinging;
  /** True while singing OR during the silence-hold grace window before guide fades back in. */
  readonly isDuckedBySinger = signal(false);
  /** Smoothly ramped gain multiplier (autoDuckFloor .. 1.0) applied to both Studio & MIDI guides. */
  readonly duckGainFactor = signal(1);

  readonly volume = signal(this.initialVolume);
  /** `null` = Auto (MIDI), otherwise a manual General MIDI program override (0..127). */
  readonly program = signal<number | null>(readStoredProgram());

  /** Effective GM program sent to SpessaSynth (resolves Auto to the song's MIDI melody program or E-Piano). */
  readonly resolvedProgram = computed(() => {
    const override = this.program();
    if (override !== null) return override;
    const fromGuide = this.guide()?.midi_program;
    if (
      typeof fromGuide === 'number' &&
      Number.isFinite(fromGuide) &&
      fromGuide >= 0 &&
      fromGuide <= 127
    ) {
      return Math.trunc(fromGuide);
    }
    return DEFAULT_AUTO_GUIDE_PROGRAM;
  });

  /** Effective audible guide volume incorporating smooth Auto ducking envelope. */
  readonly effectiveVolume = computed(() => {
    if (this.mode() === 'off') return 0;
    const base = this.volume();
    return this.mode() === 'auto' ? base * this.duckGainFactor() : base;
  });

  readonly activeInstrumentLabel = computed(
    () =>
      MIDI_GUIDE_PROGRAM_OPTIONS.find((item) => item.program === this.program())?.label ??
      'Auto (MIDI)',
  );

  private readonly suspended = signal(false);
  private readonly isArmed = computed(() => this.mode() !== 'off' && this.volume() > 0.005);
  private readonly preparedNotes = computed(() => buildPreparedNotes(this.guide()));

  private readonly guideCache = new Map<string, MelodyGuide>();
  private lastNonZeroVolume = this.initialVolume > 0.01 ? this.initialVolume : 0.65;
  private schedulerId: ReturnType<typeof setInterval> | null = null;
  private sounding: SoundingNote[] = [];
  private nextNoteIndex = 0;
  private lastClockMs = -1;
  private loadedUrl: string | null = null;
  private inFlightUrl: string | null = null;
  private inFlightPromise: Promise<void> | null = null;
  private fetchSeq = 0;
  private synthInitSeq = 0;
  private synthReady = false;
  private micOwnedByAuto = false;

  // Auto ducking hold & smooth ramp state
  private resumeHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private duckRampRafId: number | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.micPitch.setPitchTelemetryDemand?.('melody-auto-duck', false);
    });

    // Keep live pitch telemetry demand synced when Auto-duck is enabled.
    effect(() => {
      const autoActive = this.mode() === 'auto';
      untracked(() => this.micPitch.setPitchTelemetryDemand?.('melody-auto-duck', autoActive));
    });

    // 1. Feed effective volume continuously to both MIDI Karaoke melody channel and Studio Guide Synth.
    effect(() => {
      const vol = this.effectiveVolume();
      untracked(() => {
        this.midiPlayer.setMelodyVolume(vol);
        this.midiPlayer.setGuideVolume(vol);
        this.micPitch.setGuideVocalGain(vol);
      });
    });

    // 2. Sync resolved guide program whenever override or loaded song guide changes.
    effect(() => {
      const prog = this.resolvedProgram();
      untracked(() => {
        if (this.synthReady) {
          this.midiPlayer.setGuideProgram(prog);
        }
      });
    });

    // 3. Auto ducking state machine: fast duck on singing, required silence hold before gentle fade-in.
    effect(() => {
      const curMode = this.mode();
      const micOn = this.micPitch.active();
      const singing = this.singerDetected();
      const floor = this.autoDuckFloor();

      untracked(() => {
        if (curMode !== 'auto' || !micOn) {
          this.clearResumeHold();
          this.isDuckedBySinger.set(false);
          this.rampDuckFactorTo(1, 180);
          return;
        }

        if (singing) {
          this.clearResumeHold();
          this.isDuckedBySinger.set(true);
          this.rampDuckFactorTo(floor, DUCK_ATTACK_MS);
        } else if (this.isDuckedBySinger()) {
          this.rampDuckFactorTo(floor, 80);
          if (this.resumeHoldTimer === null) {
            const delayMs = Math.round(this.autoResumeDelaySec() * 1000);
            this.resumeHoldTimer = setTimeout(() => {
              this.resumeHoldTimer = null;
              if (this.mode() === 'auto' && !this.singerDetected()) {
                this.isDuckedBySinger.set(false);
                this.rampDuckFactorTo(1, DUCK_RELEASE_MS);
              }
            }, delayMs);
          }
        }
      });
    });

    // 4. Keep Studio SoundFont Guide running & clock-synced whenever armed (stays warm while ducked).
    effect(() => {
      const playing = this.audioPlayer.isPlaying();
      const canSynth = this.canSynthesize();
      const armed = this.isArmed();
      const isSuspended = this.suspended();
      const notes = this.preparedNotes();

      untracked(() => {
        if (playing && canSynth && armed && !isSuspended && notes.length > 0) {
          void this.startSoundFontGuide();
        } else {
          this.stopScheduler();
        }
      });
    });

    // 5. Auto-start mic when playback starts in persisted Auto mode; release mic only if Live Monitor is off.
    effect(() => {
      const curMode = this.mode();
      const playing = this.audioPlayer.isPlaying();
      untracked(() => {
        if (curMode === 'auto') {
          if (
            playing &&
            !this.micPitch.active() &&
            !this.micPitch.starting() &&
            this.micPitch.permissionState() !== 'denied'
          ) {
            this.micOwnedByAuto = true;
            void this.micPitch.start();
          }
        } else if (this.micOwnedByAuto) {
          this.micOwnedByAuto = false;
          if (!this.micPitch.monitorEnabled()) {
            this.micPitch.stop();
          }
        }
      });
    });

    // 6. Click-free Key/Tempo response without tearing down SoundFont.
    effect(() => {
      this.audioPlayer.effectiveSemitones();
      this.audioPlayer.tempo();
      untracked(() => {
        if (!this.synthReady) return;
        this.midiPlayer.stopGuideNotes();
        this.sounding = [];
        const clockMs = this.getCompensatedMediaMs();
        this.lastClockMs = clockMs;
        this.nextNoteIndex = this.findNoteIndexAtMs(clockMs);
      });
    });
  }

  /** Pauses Studio Guide Synth cleanly before Studio <-> MIDI transitions so shared SpessaSynth never races. */
  suspend(): void {
    this.suspended.set(true);
    this.stopScheduler();
  }

  resume(): void {
    this.suspended.set(false);
  }

  setMode(mode: MelodyGuideMode): void {
    if (mode !== 'off' && this.volume() <= 0.005) {
      const restored = this.lastNonZeroVolume > 0.01 ? this.lastNonZeroVolume : 0.65;
      this.volume.set(restored);
      storage.set(MELODY_VOLUME_KEY, String(restored));
    }
    this.mode.set(mode);
    storage.set(MELODY_MODE_KEY, mode);

    if (mode === 'auto') {
      if (!this.micPitch.active() && !this.micPitch.starting()) {
        this.micOwnedByAuto = true;
        void this.micPitch.start();
      }
    } else if (this.micOwnedByAuto) {
      this.micOwnedByAuto = false;
      if (!this.micPitch.monitorEnabled()) {
        this.micPitch.stop();
      }
    }

    if (mode === 'off') {
      this.stopScheduler();
    }
  }

  setAutoResumeDelaySec(seconds: number): void {
    const clamped = Number.isFinite(seconds)
      ? Math.round(Math.max(0.5, Math.min(5.0, seconds)) * 10) / 10
      : 2.0;
    this.autoResumeDelaySec.set(clamped);
    storage.set(MELODY_RESUME_DELAY_KEY, String(clamped));
  }

  setAutoDuckFloor(floor: number): void {
    const clamped = Number.isFinite(floor)
      ? Math.round(Math.max(0, Math.min(0.4, floor)) * 100) / 100
      : 0.12;
    this.autoDuckFloor.set(clamped);
    storage.set(MELODY_DUCK_FLOOR_KEY, String(clamped));
  }

  cycleMode(): MelodyGuideMode {
    const cur = this.mode();
    const next: MelodyGuideMode = cur === 'off' ? 'manual' : cur === 'manual' ? 'auto' : 'off';
    this.setMode(next);
    return next;
  }

  setVolume(value: number): void {
    const clamped = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    if (clamped > 0.01) this.lastNonZeroVolume = clamped;
    this.volume.set(clamped);
    storage.set(MELODY_VOLUME_KEY, String(clamped));
    if (clamped <= 0.005 && this.mode() !== 'off') {
      this.setMode('off');
    } else if (clamped > 0.005 && this.mode() === 'off') {
      this.setMode('manual');
    }
  }

  toggleMute(): void {
    if (this.mode() !== 'off' && this.volume() > 0.005) {
      if (this.volume() > 0.01) this.lastNonZeroVolume = this.volume();
      this.setMode('off');
    } else {
      if (this.volume() <= 0.01) {
        this.volume.set(this.lastNonZeroVolume > 0.01 ? this.lastNonZeroVolume : 0.65);
        storage.set(MELODY_VOLUME_KEY, String(this.volume()));
      }
      this.setMode('manual');
    }
  }

  setProgram(program: number | null): void {
    const next =
      typeof program === 'number' && Number.isFinite(program) && program >= 0 && program <= 127
        ? Math.trunc(program)
        : null;
    this.program.set(next);
    storage.set(MELODY_PROGRAM_KEY, next === null ? 'auto' : String(next));
    this.midiPlayer.setGuideProgram(this.resolvedProgram());
  }

  async loadForSong(
    song: Pick<
      SongManifest,
      'artist' | 'album' | 'title' | 'melody_url' | 'melody_midi_url' | 'has_melody_guide' | 'has_midi_karaoke'
    > | null,
    mode: PlaybackSourceMode = 'audio',
  ): Promise<void> {
    let url: string | null = null;
    if (mode === 'midi') {
      url = song?.melody_midi_url ?? song?.melody_url ?? null;
    } else if (song?.has_melody_guide) {
      // Use the FastAPI endpoint so the backend resolves and caches `midi_program` from the attached MIDI file.
      url =
        song.artist && song.album && song.title
          ? `${API_URL}/api/songs/${encodeURIComponent(song.artist)}/${encodeURIComponent(song.album)}/${encodeURIComponent(song.title)}/melody`
          : (song.melody_url ?? null);
    }

    if (!url) {
      this.resetActiveGuide();
      return;
    }
    if (this.loadedUrl === url && this.guide() !== null) {
      return;
    }

    const cached = this.guideCache.get(url);
    if (cached) {
      this.guideCache.delete(url);
      this.guideCache.set(url, cached);
      this.applyLoadedGuide(url, cached);
      return;
    }

    if (this.inFlightUrl === url && this.inFlightPromise) {
      return this.inFlightPromise;
    }

    const seq = ++this.fetchSeq;
    this.loading.set(true);
    const task = (async (): Promise<void> => {
      try {
        const res = await fetch(url, { cache: 'no-cache' });
        if (seq !== this.fetchSeq) return;
        if (!res.ok) {
          this.resetActiveGuide();
          return;
        }
        const data = (await res.json()) as MelodyGuide;
        if (seq !== this.fetchSeq) return;
        if (!data || !Array.isArray(data.notes) || data.notes.length === 0) {
          this.resetActiveGuide();
          return;
        }
        if (this.guideCache.size >= MAX_CACHED_GUIDES) {
          const oldest = this.guideCache.keys().next().value;
          if (oldest) this.guideCache.delete(oldest);
        }
        this.guideCache.set(url, data);
        this.applyLoadedGuide(url, data);
      } catch {
        if (seq === this.fetchSeq) {
          this.resetActiveGuide();
        }
      } finally {
        if (this.inFlightUrl === url) {
          this.inFlightUrl = null;
          this.inFlightPromise = null;
        }
        if (seq === this.fetchSeq) {
          this.loading.set(false);
        }
      }
    })();
    this.inFlightUrl = url;
    this.inFlightPromise = task;
    return task;
  }

  /** Clears active guide, resets ducking state, and releases Auto mic if Live Monitor is off. */
  clear(): void {
    this.guideCache.clear();
    this.resetActiveGuide();
    this.clearResumeHold();
    this.cancelDuckRamp();
    this.isDuckedBySinger.set(false);
    this.duckGainFactor.set(1);
    if (this.micOwnedByAuto) {
      this.micOwnedByAuto = false;
      if (!this.micPitch.monitorEnabled()) {
        this.micPitch.stop();
      }
    }
  }

  private clearResumeHold(): void {
    if (this.resumeHoldTimer !== null) {
      clearTimeout(this.resumeHoldTimer);
      this.resumeHoldTimer = null;
    }
  }

  private cancelDuckRamp(): void {
    if (this.duckRampRafId !== null) {
      cancelAnimationFrame(this.duckRampRafId);
      this.duckRampRafId = null;
    }
  }

  private rampDuckFactorTo(target: number, durationMs: number): void {
    this.cancelDuckRamp();
    const startVal = this.duckGainFactor();
    if (Math.abs(target - startVal) < 0.005 || durationMs <= 0) {
      this.duckGainFactor.set(target);
      return;
    }

    const startPerf = performance.now();
    const step = (): void => {
      const t = Math.max(0, Math.min(1, (performance.now() - startPerf) / durationMs));
      const eased = 1 - (1 - t) * (1 - t);
      this.duckGainFactor.set(startVal + (target - startVal) * eased);
      if (t < 1) {
        this.duckRampRafId = requestAnimationFrame(step);
      } else {
        this.duckRampRafId = null;
      }
    };
    this.duckRampRafId = requestAnimationFrame(step);
  }

  private applyLoadedGuide(url: string, data: MelodyGuide): void {
    this.loadedUrl = url;
    this.guide.set(data);
    this.hasGuide.set(true);
    this.nextNoteIndex = 0;
    this.lastClockMs = -1;
  }

  private resetActiveGuide(): void {
    this.fetchSeq += 1;
    this.inFlightUrl = null;
    this.inFlightPromise = null;
    this.stopScheduler();
    this.loadedUrl = null;
    this.guide.set(null);
    this.hasGuide.set(false);
    this.loading.set(false);
    this.nextNoteIndex = 0;
    this.lastClockMs = -1;
  }

  private async startSoundFontGuide(): Promise<void> {
    if (this.suspended() || this.audioPlayer.playbackMode() !== 'audio') return;
    if (this.synthReady && this.schedulerId !== null) return;
    this.stopScheduler();
    const seq = ++this.synthInitSeq;
    const bus = this.audioPlayer.getAuxBus();
    const ok = await this.midiPlayer.prepareGuideSynth(
      bus.context,
      bus.input,
      this.resolvedProgram(),
      this.effectiveVolume(),
    );
    if (
      !ok ||
      seq !== this.synthInitSeq ||
      this.suspended() ||
      this.audioPlayer.playbackMode() !== 'audio' ||
      !this.audioPlayer.isPlaying() ||
      !this.canSynthesize() ||
      !this.isArmed()
    ) {
      return;
    }

    this.synthReady = true;
    const clockMs = this.getCompensatedMediaMs();
    this.lastClockMs = clockMs;
    this.nextNoteIndex = this.findNoteIndexAtMs(clockMs);
    this.tickScheduler();
    this.schedulerId = setInterval(() => this.tickScheduler(), SCHEDULER_INTERVAL_MS);
  }

  private stopScheduler(): void {
    this.synthInitSeq++;
    if (this.schedulerId !== null) {
      clearInterval(this.schedulerId);
      this.schedulerId = null;
    }
    if (this.sounding.length > 0 || this.synthReady) {
      this.midiPlayer.stopGuideNotes();
      this.sounding = [];
      this.synthReady = false;
    }
  }

  private getCompensatedMediaMs(): number {
    const liveS = this.audioPlayer.getLiveCurrentTime();
    const stemLatencyS = this.audioPlayer.getStemOutputLatencySeconds();
    const tempo = Math.max(0.5, this.audioPlayer.tempo());
    return Math.max(0, (liveS - stemLatencyS * tempo) * 1000);
  }

  private tickScheduler(): void {
    const notes = this.preparedNotes();
    if (
      !this.synthReady ||
      this.suspended() ||
      notes.length === 0 ||
      this.audioPlayer.playbackMode() !== 'audio' ||
      !this.audioPlayer.isPlaying() ||
      !this.canSynthesize() ||
      !this.isArmed()
    ) {
      this.stopScheduler();
      return;
    }

    const nowMs = this.getCompensatedMediaMs();

    if (this.lastClockMs >= 0 && Math.abs(nowMs - this.lastClockMs) > SEEK_JUMP_THRESHOLD_S * 1000) {
      this.midiPlayer.stopGuideNotes();
      this.sounding = [];
      this.nextNoteIndex = this.findNoteIndexAtMs(nowMs);
    }
    this.lastClockMs = nowMs;

    if (this.sounding.length > 0) {
      const stillActive: SoundingNote[] = [];
      for (const active of this.sounding) {
        if (nowMs >= active.endMediaMs) {
          this.midiPlayer.playGuideNoteOff(active.midiPlayed);
        } else {
          stillActive.push(active);
        }
      }
      this.sounding = stillActive;
    }

    const shift = Math.round(this.audioPlayer.effectiveSemitones());

    while (this.nextNoteIndex < notes.length) {
      const note = notes[this.nextNoteIndex];
      if (note.start_ms > nowMs + 12) break;
      this.nextNoteIndex += 1;

      if (note.end_ms <= nowMs + 20) continue;

      for (const prev of this.sounding) {
        this.midiPlayer.playGuideNoteOff(prev.midiPlayed);
      }
      this.sounding = [];

      const playedMidi = Math.max(24, Math.min(108, note.midi + shift));
      const vel = Math.round(52 + note.velocity * 62);
      this.midiPlayer.playGuideNoteOn(playedMidi, vel);
      this.sounding.push({ midiPlayed: playedMidi, endMediaMs: note.end_ms });
    }
  }

  private findNoteIndexAtMs(targetMs: number): number {
    const notes = this.preparedNotes();
    let lo = 0;
    let hi = notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (notes[mid].end_ms <= targetMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}