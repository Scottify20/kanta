import { computed, effect, inject, Injectable, signal, untracked } from '@angular/core';
import { catchError, EMPTY } from 'rxjs';
import type { SongManifest } from '../api/songs.service';
import { SongsService } from '../api/songs.service';
import { AudioPlayerService } from '../audio/audio-player.service';
import { SettingsService, UiDefaults } from '../api/settings.service';
import {
  clampKeyShift,
  describeDuetParts,
  formatSemitoneShift,
  rangeForDuetPart,
  recommendSoloKey,
} from './vocal-fit';
import {
  UserProfile,
  QueueSingerAssignment,
  ProfileVoiceType,
  VocalCharacter,
  KeyRecommendation,
} from './party-session.models';
import {
  createProfileFromPreset,
  recommendDuetKey,
} from './vocal-classification';
import {
  loadSavedProfiles,
  loadSessionRoster,
  saveSessionRoster,
  loadSessionActiveSingerId,
  saveSessionActiveSingerId,
  loadSessionDuetSingerId,
  saveSessionDuetSingerId,
  loadSessionQueueAssignments,
  saveSessionQueueAssignments,
  loadSessionLastRoundRobinId,
  loadAutoAdjustKey,
  loadRoundRobinEnabled,
  PROFILE_STORAGE_KEY,
  AUTO_ADJUST_STORAGE_KEY,
  ROUND_ROBIN_STORAGE_KEY,
  SESSION_LAST_ROUND_ROBIN_KEY,
} from './party-storage';

export * from './party-session.models';
export * from './vocal-classification';
export {
  clampKeyShift,
  describeDuetParts,
  formatSemitoneShift,
  recommendSoloKey,
} from './vocal-fit';
export type {
  DuetPartRole,
  DuetPartSummary,
  DuetPartsInfo,
  SoloFitStatus,
  SoloKeyRecommendation,
} from './vocal-fit';

const UNASSIGNED_QUEUE_ENTRY: QueueSingerAssignment = {
  primarySingerId: null,
  secondarySingerId: null,
  prioritySingerId: null,
};

function normalizeVoiceCharacter(value: unknown): VocalCharacter {
  return value === 'male' || value === 'neutral' || value === 'female' ? value : 'auto';
}

function normalizeVocalFormantHz(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 900 || value > 2400) return null;
  return Math.round(value * 10) / 10;
}

@Injectable({ providedIn: 'root' })
export class PartySessionService {
  private readonly songs = inject(SongsService);
  private readonly audio = inject(AudioPlayerService);
  private readonly settingsService = inject(SettingsService);

  private readonly _savedProfiles = signal(loadSavedProfiles());
  readonly savedProfiles = this._savedProfiles.asReadonly();
  private readonly _autoAdjustKey = signal(loadAutoAdjustKey());
  readonly autoAdjustKey = this._autoAdjustKey.asReadonly();
  private readonly _roundRobinEnabled = signal(loadRoundRobinEnabled());
  readonly roundRobinEnabled = this._roundRobinEnabled.asReadonly();

  private readonly _roster = signal<UserProfile[]>(loadSessionRoster());
  readonly roster = this._roster.asReadonly();

  private readonly _activeSingerId = signal<string | null>(loadSessionActiveSingerId());
  readonly activeSingerId = this._activeSingerId.asReadonly();
  readonly activeSinger = computed(
    () => this.roster().find((singer) => singer.id === this.activeSingerId()) ?? null,
  );

  private readonly _duetSingerId = signal<string | null>(loadSessionDuetSingerId());
  readonly duetSingerId = this._duetSingerId.asReadonly();
  readonly duetSinger = computed(
    () => this.roster().find((singer) => singer.id === this.duetSingerId()) ?? null,
  );

  private readonly _singerForFitSorting = signal<UserProfile | null>(null);
  readonly singerForFitSorting = computed(() => this._singerForFitSorting() ?? null);

  private readonly _queueAssignments = signal<Record<string, QueueSingerAssignment>>(
    loadSessionQueueAssignments(),
  );
  readonly queueAssignments = this._queueAssignments.asReadonly();

  private readonly _lastAssignedSingerId = signal<string | null>(loadSessionLastRoundRobinId());

  /**
   * Current singer for the active queue item.
   * Unassigned queued songs remain unassigned ("Anyone") even when singers join the party later.
   */
  readonly currentSinger = computed<UserProfile | null>(() => {
    const currentTaskId = this.songs.currentQueueTaskId();
    if (currentTaskId) {
      const assignment = this.queueAssignment(currentTaskId);
      return assignment.primarySingerId
        ? (this.roster().find((s) => s.id === assignment.primarySingerId) ?? null)
        : null;
    }
    return this.activeSinger();
  });

  readonly currentSingerId = computed<string | null>(() => {
    const currentTaskId = this.songs.currentQueueTaskId();
    if (currentTaskId) {
      return this.currentSinger()?.id ?? null;
    }
    return this.currentSinger()?.id ?? this.activeSingerId();
  });

  readonly currentDuetSinger = computed<UserProfile | null>(() => {
    const song = this.songs.currentSong();
    if (!song?.is_duet) return null;

    const currentTaskId = this.songs.currentQueueTaskId();
    if (currentTaskId) {
      const assignment = this.queueAssignment(currentTaskId);
      return assignment.secondarySingerId
        ? (this.roster().find((s) => s.id === assignment.secondarySingerId) ?? null)
        : null;
    }
    return this.duetSinger();
  });

  readonly keyRecommendation = computed<KeyRecommendation | null>(() => {
    const song = this.songs.currentSong();
    if (!song) return null;
    const taskId = this.songs.currentQueueTaskId();
    if (taskId) {
      return this.recommendQueueItem(taskId, song);
    }
    const singer = this.currentSinger();
    if (!singer) return null;
    const duetSinger = this.currentDuetSinger();
    if (song.is_duet && duetSinger) return recommendDuetKey(song, singer, duetSinger);
    return recommendSoloKey(song, singer);
  });

  readonly appliedSemitones = computed(() =>
    this.autoAdjustKey() ? (this.keyRecommendation()?.semitones ?? 0) : 0,
  );

  private primaryHostId: string | null = this._roster()[0]?.id ?? null;
  private guestNumber = 0;

  constructor() {
    this.hydrateProfilesFromBackend();

    effect(() => {
      const taskId = this.songs.currentQueueTaskId();
      if (!taskId) return;

      untracked(() => {
        const song = this.songs.currentSong();
        const assignment = this.queueAssignment(taskId);
        if (assignment.primarySingerId && assignment.primarySingerId !== this._activeSingerId()) {
          this._activeSingerId.set(assignment.primarySingerId);
        }
        if (song?.is_duet) {
          this._duetSingerId.set(assignment.secondarySingerId ?? null);
        } else {
          this._duetSingerId.set(null);
        }
      });
    });

    effect(() => saveSessionRoster(this.roster()));
    effect(() => saveSessionActiveSingerId(this.activeSingerId()));
    effect(() => saveSessionDuetSingerId(this.duetSingerId()));
    effect(() => saveSessionQueueAssignments(this.queueAssignments()));
  }

  /** Pulls household singer profiles from backend; migrates legacy localStorage profiles on first boot. */
  hydrateProfilesFromBackend(): void {
    this.settingsService
      .getProfiles()
      .pipe(catchError(() => EMPTY))
      .subscribe((remote) => {
        const local = this.savedProfiles();
        if (remote.length > 0) {
          this.replaceSavedProfilesFromBackend(remote);
        } else if (local.length > 0) {
          this.settingsService
            .syncProfiles(local, false)
            .pipe(catchError(() => EMPTY))
            .subscribe((synced) => this.replaceSavedProfilesFromBackend(synced));
        }
      });
  }

  replaceSavedProfilesFromBackend(profiles: UserProfile[]): void {
    const cleaned = profiles.map((p) => ({
      ...p,
      voiceCharacter: normalizeVoiceCharacter(p.voiceCharacter),
      vocalFormantHz: normalizeVocalFormantHz(p.vocalFormantHz),
      isGuest: false,
    }));
    this._savedProfiles.set(cleaned);
    this.persistProfilesLocal();
    const byId = new Map(cleaned.map((p) => [p.id, p]));
    this._roster.update((roster) =>
      roster.map((item) => (!item.isGuest && byId.has(item.id) ? byId.get(item.id)! : item)),
    );
    this.syncPlaybackKey();
  }

  /** Softly updates a singer's in-memory learned tessitura without modifying saved manual bounds. */
  applyLearnedTessitura(
    singerId: string,
    learned: { minHz: number; maxHz: number; weight: number; performances: number },
  ): void {
    const patch = {
      learnedTessituraMinHz: learned.minHz,
      learnedTessituraMaxHz: learned.maxHz,
      learnedTessituraWeight: Math.max(0, Math.min(0.45, learned.weight)),
      learnedTessituraPerformances: learned.performances,
    };
    this._savedProfiles.update((list) =>
      list.map((p) => (p.id === singerId ? { ...p, ...patch } : p)),
    );
    this._roster.update((list) =>
      list.map((p) => (p.id === singerId ? { ...p, ...patch } : p)),
    );
    this.syncPlaybackKey();
  }

  hydrateUiFromBackend(ui?: UiDefaults | null): void {
    if (!ui) return;
    if (typeof ui.auto_adjust_key === 'boolean') {
      this._autoAdjustKey.set(ui.auto_adjust_key);
      try {
        globalThis.localStorage?.setItem(AUTO_ADJUST_STORAGE_KEY, String(ui.auto_adjust_key));
      } catch {}
    }
    if (typeof ui.round_robin_enabled === 'boolean') {
      this._roundRobinEnabled.set(ui.round_robin_enabled);
      try {
        globalThis.localStorage?.setItem(ROUND_ROBIN_STORAGE_KEY, String(ui.round_robin_enabled));
      } catch {}
    }
    this.syncPlaybackKey();
  }

  setAutoAdjustKey(enabled: boolean): void {
    this._autoAdjustKey.set(enabled);
    try {
      globalThis.localStorage?.setItem(AUTO_ADJUST_STORAGE_KEY, String(enabled));
    } catch {}
    this.settingsService
      .patchUiSettings({ auto_adjust_key: enabled })
      .pipe(catchError(() => EMPTY))
      .subscribe();
    this.syncPlaybackKey();
  }

  setRoundRobinEnabled(enabled: boolean): void {
    this._roundRobinEnabled.set(enabled);
    try {
      globalThis.localStorage?.setItem(ROUND_ROBIN_STORAGE_KEY, String(enabled));
    } catch {}
    this.settingsService
      .patchUiSettings({ round_robin_enabled: enabled })
      .pipe(catchError(() => EMPTY))
      .subscribe();
  }

  /** Reorders the active session roster (used as the turn order when Round-Robin / Turns is active). */
  reorderRoster(orderedIds: readonly string[]): boolean {
    const current = this.roster();
    if (current.length < 2) return false;

    const byId = new Map(current.map((s) => [s.id, s]));
    const next: UserProfile[] = [];
    const seen = new Set<string>();

    for (const id of orderedIds) {
      const profile = byId.get(id);
      if (profile && !seen.has(id)) {
        seen.add(id);
        next.push(profile);
      }
    }
    for (const profile of current) {
      if (!seen.has(profile.id)) {
        next.push(profile);
      }
    }

    const changed = next.some((s, idx) => s.id !== current[idx]?.id);
    if (!changed) return false;

    this._roster.set(next);
    this.primaryHostId = next[0]?.id ?? null;
    return true;
  }

  async applyActiveKeyToPlayback(): Promise<void> {
    if (!this.audio.hasMedia) return;
    try {
      const taskId = this.songs.currentQueueTaskId();
      const song = this.songs.currentSong();
      if (taskId && song) {
        await this.applyQueueItemKey(song, taskId);
      } else {
        await this.audio.setSemitoneShift(this.appliedSemitones());
      }
    } catch (error) {
      console.warn('Could not apply party key recommendation:', error);
    }
  }

  async applyQueueItemKey(song: SongManifest, taskId: string): Promise<void> {
    if (!this.audio.hasMedia) return;
    const recommendation = this.recommendQueueItem(taskId, song);
    try {
      await this.audio.setSemitoneShift(
        this.autoAdjustKey() ? (recommendation?.semitones ?? 0) : 0,
      );
    } catch (error) {
      console.warn('Could not apply queued singer key:', error);
    }
  }

  saveProfile(profile: UserProfile): UserProfile {
    if (!profile.id.trim() || !profile.name.trim()) {
      throw new Error('A saved singer profile needs an id and name.');
    }
    const saved: UserProfile = {
      ...profile,
      name: profile.name.trim(),
      voiceCharacter: normalizeVoiceCharacter(profile.voiceCharacter),
      vocalFormantHz: normalizeVocalFormantHz(profile.vocalFormantHz),
      isGuest: false,
    };
    const profiles = this.savedProfiles().filter((item) => item.id !== saved.id);
    this._savedProfiles.set([...profiles, saved]);
    this.persistProfilesLocal();
    this._roster.update((roster) => roster.map((item) => (item.id === saved.id ? saved : item)));
    this.settingsService
      .saveProfile(saved)
      .pipe(catchError(() => EMPTY))
      .subscribe();
    this.syncPlaybackKey();
    return saved;
  }

  deleteSavedProfile(profileId: string): boolean {
    if (!this.savedProfiles().some((profile) => profile.id === profileId)) return false;
    this._savedProfiles.update((profiles) => profiles.filter((profile) => profile.id !== profileId));
    this.persistProfilesLocal();
    this.removeSinger(profileId, true);
    this.settingsService
      .deleteProfile(profileId)
      .pipe(catchError(() => EMPTY))
      .subscribe();
    return true;
  }

  updateGuestProfile(profile: UserProfile): UserProfile {
    const guest = this.roster().find((item) => item.id === profile.id && item.isGuest);
    if (!guest) throw new Error(`Quick guest not found: ${profile.id}`);
    const updated: UserProfile = {
      ...profile,
      name: profile.name.trim(),
      voiceCharacter: normalizeVoiceCharacter(profile.voiceCharacter),
      vocalFormantHz: normalizeVocalFormantHz(profile.vocalFormantHz),
      isGuest: true,
    };
    this._roster.update((roster) => roster.map((item) => (item.id === updated.id ? updated : item)));
    this.syncPlaybackKey();
    return updated;
  }

  addSavedProfile(profileId: string): UserProfile {
    const profile = this.savedProfiles().find((item) => item.id === profileId);
    if (!profile) throw new Error(`Saved singer profile not found: ${profileId}`);
    const existing = this.roster().find((item) => item.id === profileId);
    if (existing) return existing;
    this.addSingerToRoster({
      ...profile,
      voiceCharacter: normalizeVoiceCharacter(profile.voiceCharacter),
      vocalFormantHz: normalizeVocalFormantHz(profile.vocalFormantHz),
      isGuest: false,
    });
    return profile;
  }

  quickAddGuest(
    name = '',
    voiceType: ProfileVoiceType = 'Uncalibrated',
    accentColor?: string,
    avatar?: string | null,
    calibratedRange?: {
      minHz: number | null;
      maxHz: number | null;
      minNote: string | null;
      maxNote: string | null;
      tessituraMinHz: number | null;
      tessituraMaxHz: number | null;
    } | null,
    voiceCharacter: VocalCharacter = 'auto',
    vocalFormantHz: number | null = null,
  ): UserProfile {
    this.guestNumber += 1;
    const base = createProfileFromPreset(voiceType, name.trim() || `Guest ${this.guestNumber}`);
    const sessionGuest: UserProfile = {
      ...base,
      accentColor: accentColor ?? base.accentColor,
      avatar: avatar ?? null,
      voiceCharacter: normalizeVoiceCharacter(voiceCharacter),
      vocalFormantHz: normalizeVocalFormantHz(vocalFormantHz),
      isGuest: true,
      ...(calibratedRange ?? {}),
    };
    this.addSingerToRoster(sessionGuest);
    return sessionGuest;
  }

  hasExplicitQueueAssignment(taskId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this._queueAssignments(), taskId);
  }

  setExplicitQueueAssignment(taskId: string, assignment: QueueSingerAssignment): void {
    this._queueAssignments.update((assignments) => ({
      ...assignments,
      [taskId]: assignment,
    }));
    if (assignment.primarySingerId) {
      this.rememberLastAssignedSinger(assignment.primarySingerId);
    }
    if (this.songs.currentQueueTaskId() === taskId) {
      if (assignment.primarySingerId) {
        this._activeSingerId.set(assignment.primarySingerId);
      }
      this._duetSingerId.set(assignment.secondarySingerId ?? null);
      this.syncPlaybackKey();
    }
  }

  /**
   * Returns an existing queue assignment or initializes an unassigned ("Anyone") entry.
   * Never auto-claims previously unassigned songs when a new singer joins the party.
   */
  ensureQueueAssignment(taskId: string, _isDuet = false): QueueSingerAssignment {
    const existing = this._queueAssignments()[taskId];
    if (existing) {
      return existing;
    }
    const assignment: QueueSingerAssignment = { ...UNASSIGNED_QUEUE_ENTRY };
    this._queueAssignments.update((assignments) => ({ ...assignments, [taskId]: assignment }));
    return assignment;
  }

  /**
   * Reads a queued track's assignment. Tracks with no explicit assignment stay unassigned ("Anyone")
   * rather than silently inheriting whoever joins the roster later.
   */
  queueAssignment(taskId: string): QueueSingerAssignment {
    const existing = this._queueAssignments()[taskId];
    return existing !== undefined ? existing : UNASSIGNED_QUEUE_ENTRY;
  }

  queueSinger(taskId: string, part: 'primary' | 'secondary' = 'primary'): UserProfile | null {
    const assignment = this.queueAssignment(taskId);
    const singerId = part === 'primary' ? assignment.primarySingerId : assignment.secondarySingerId;
    return singerId ? (this.roster().find((singer) => singer.id === singerId) ?? null) : null;
  }

  assignQueueSinger(
    taskId: string,
    singerId: string,
    part: 'primary' | 'secondary' = 'primary',
  ): boolean {
    if (!this.roster().some((singer) => singer.id === singerId)) return false;
    const assignment = this.ensureQueueAssignment(taskId, part === 'secondary');
    if (
      (part === 'primary' && singerId === assignment.secondarySingerId) ||
      (part === 'secondary' && singerId === assignment.primarySingerId)
    ) {
      return false;
    }
    this._queueAssignments.update((assignments) => ({
      ...assignments,
      [taskId]: {
        ...assignment,
        [part === 'primary' ? 'primarySingerId' : 'secondarySingerId']: singerId,
        ...(assignment.prioritySingerId === singerId ? {} : { prioritySingerId: null }),
      },
    }));
    if (part === 'primary') {
      this.rememberLastAssignedSinger(singerId);
    }
    if (this.songs.currentQueueTaskId() === taskId) {
      if (part === 'primary') this._activeSingerId.set(singerId);
      else this._duetSingerId.set(singerId);
      this.syncPlaybackKey();
    }
    return true;
  }

  clearQueueSinger(taskId: string, part: 'primary' | 'secondary' = 'primary'): void {
    const assignment = this.ensureQueueAssignment(taskId, part === 'secondary');
    this._queueAssignments.update((assignments) => ({
      ...assignments,
      [taskId]: {
        ...assignment,
        [part === 'primary' ? 'primarySingerId' : 'secondarySingerId']: null,
        prioritySingerId: null,
      },
    }));
    if (this.songs.currentQueueTaskId() === taskId) {
      if (part === 'secondary') this._duetSingerId.set(null);
      this.syncPlaybackKey();
    }
  }

  setQueueKeyPriority(taskId: string, singerId: string | null): boolean {
    const assignment = this.ensureQueueAssignment(taskId);
    if (
      singerId !== null &&
      singerId !== 'original' &&
      singerId !== assignment.primarySingerId &&
      singerId !== assignment.secondarySingerId
    ) {
      return false;
    }
    this._queueAssignments.update((assignments) => ({
      ...assignments,
      [taskId]: { ...assignment, prioritySingerId: singerId },
    }));
    if (this.songs.currentQueueTaskId() === taskId) this.syncPlaybackKey();
    return true;
  }

  removeQueueAssignment(taskId: string): void {
    this._queueAssignments.update((assignments) => {
      if (!assignments[taskId]) return assignments;
      const next = { ...assignments };
      delete next[taskId];
      return next;
    });
  }

  clearQueueAssignments(): void {
    this._queueAssignments.set({});
    this._lastAssignedSingerId.set(null);
    try {
      globalThis.sessionStorage?.removeItem(SESSION_LAST_ROUND_ROBIN_KEY);
    } catch {}
  }

  recommendQueueItem(taskId: string, song: SongManifest): KeyRecommendation | null {
    const assignment = this.queueAssignment(taskId);
    const primary = assignment.primarySingerId
      ? (this.roster().find((singer) => singer.id === assignment.primarySingerId) ?? null)
      : null;
    const secondary = assignment.secondarySingerId
      ? (this.roster().find((singer) => singer.id === assignment.secondarySingerId) ?? null)
      : null;

    if (!primary && !secondary) return null;
    if (!primary && secondary) {
      return recommendSoloKey(song.is_duet ? rangeForDuetPart(song, 'v2') : song, secondary);
    }
    if (!primary) return null;

    if (song.is_duet && secondary) {
      const duet = recommendDuetKey(song, primary, secondary);
      if (!duet) return null;

      if (assignment.prioritySingerId === 'original') {
        return { ...duet, semitones: 0, biasedToward: 'original' };
      }

      if (!duet.conflict || !assignment.prioritySingerId) return duet;
      const priority = this.roster().find((singer) => singer.id === assignment.prioritySingerId);
      if (!priority) return duet;

      const partRange = rangeForDuetPart(song, priority.id === secondary.id ? 'v2' : 'v1');
      const fit = recommendSoloKey(partRange, priority);
      return { ...duet, semitones: fit.semitones, biasedToward: priority.id };
    }

    return recommendSoloKey(song, primary);
  }

  promoteGuest(guestId: string): UserProfile {
    const guest = this.roster().find((item) => item.id === guestId && item.isGuest);
    if (!guest) throw new Error(`Quick guest not found: ${guestId}`);
    const saved = this.saveProfile({ ...guest, isGuest: false });
    this._roster.update((roster) => roster.map((item) => (item.id === guestId ? saved : item)));
    this.syncPlaybackKey();
    return saved;
  }

  clearGuests(): number {
    const remaining = this.roster().filter((singer) => !singer.isGuest);
    const removedIds = new Set(
      this.roster()
        .filter((singer) => singer.isGuest)
        .map((singer) => singer.id),
    );
    if (this.primaryHostId && removedIds.has(this.primaryHostId)) {
      this.primaryHostId = remaining[0]?.id ?? null;
    }
    this.updateRoster(remaining, removedIds, true);
    return removedIds.size;
  }

  removeSinger(singerId: string, unassignSongs = false): boolean {
    const roster = this.roster();
    if (!roster.some((singer) => singer.id === singerId)) return false;
    const remaining = roster.filter((singer) => singer.id !== singerId);
    if (singerId === this.primaryHostId) {
      this.primaryHostId = remaining[0]?.id ?? null;
    }
    this.updateRoster(remaining, new Set([singerId]), unassignSongs);
    return true;
  }

  setActiveSinger(singerId: string | null): boolean {
    if (singerId === null) {
      this._activeSingerId.set(null);
      this._duetSingerId.set(null);
      const currentTaskId = this.songs.currentQueueTaskId();
      if (currentTaskId) {
        const current = this.ensureQueueAssignment(currentTaskId);
        this._queueAssignments.update((assignments) => ({
          ...assignments,
          [currentTaskId]: {
            ...current,
            primarySingerId: null,
            prioritySingerId: null,
          },
        }));
      }
      this.syncPlaybackKey();
      return true;
    }

    if (!this.roster().some((singer) => singer.id === singerId)) return false;
    this._activeSingerId.set(singerId);
    this.rememberLastAssignedSinger(singerId);

    if (this.duetSingerId() === singerId) this._duetSingerId.set(null);
    const currentTaskId = this.songs.currentQueueTaskId();
    if (currentTaskId) {
      const current = this.ensureQueueAssignment(currentTaskId);
      this._queueAssignments.update((assignments) => ({
        ...assignments,
        [currentTaskId]: {
          ...current,
          primarySingerId: singerId,
          secondarySingerId:
            current.secondarySingerId === singerId ? null : current.secondarySingerId,
          prioritySingerId: null,
        },
      }));
    }
    this.syncPlaybackKey();
    return true;
  }

  setSingerforFitSortingId(profile: UserProfile | null): boolean {
    if (!profile) {
      this._singerForFitSorting.set(null);
      return true;
    }
    this._singerForFitSorting.set(profile);
    return true;
  }

  clearSingerforFitSortingId(): void {
    this._singerForFitSorting.set(null);
  }

  /**
   * Suggests the best pre-selected singer for a new song prompt (still confirmed by the user).
   * When Turns (Round-Robin) is enabled, rotates through the drag-ordered roster.
   */
  suggestNextTurnSingerId(afterSingerId?: string | null): string | null {
    const singers = this.roster();
    if (!singers.length) return null;
    if (singers.length === 1) return singers[0].id;

    if (this.roundRobinEnabled()) {
      const anchorId =
        afterSingerId ??
        this._lastAssignedSingerId() ??
        this.currentSingerId() ??
        this.activeSingerId();
      if (anchorId) {
        const idx = singers.findIndex((s) => s.id === anchorId);
        if (idx >= 0) {
          return singers[(idx + 1) % singers.length].id;
        }
      }
      return singers[0].id;
    }

    return this.activeSingerId() ?? singers[0].id;
  }

  computeRoundRobinOrder(
    items: readonly { task_id: string }[],
    currentTaskId: string | null,
  ): string[] | null {
    if (!this.roundRobinEnabled() || items.length < 2) return null;

    const currentIdx = currentTaskId
      ? items.findIndex((item) => item.task_id === currentTaskId)
      : -1;
    const lockedCount = currentIdx >= 0 ? currentIdx + 1 : 0;
    const locked = items.slice(0, lockedCount);
    const upcoming = items.slice(lockedCount);
    if (upcoming.length < 2) return null;

    const buckets = new Map<string, string[]>();
    for (const item of upcoming) {
      const singerKey = this.queueAssignment(item.task_id).primarySingerId ?? '__unassigned__';
      const list = buckets.get(singerKey);
      if (list) list.push(item.task_id);
      else buckets.set(singerKey, [item.task_id]);
    }
    if (buckets.size < 2) return null;

    const rosterIds = this.roster()
      .map((s) => s.id)
      .filter((id) => buckets.has(id));
    const extraKeys = [...buckets.keys()].filter((k) => !rosterIds.includes(k));
    let turnOrder = [...rosterIds, ...extraKeys];

    if (currentIdx >= 0) {
      const currentSingerId = this.queueAssignment(items[currentIdx].task_id).primarySingerId;
      const anchor = currentSingerId ? turnOrder.indexOf(currentSingerId) : -1;
      if (anchor >= 0) {
        turnOrder = [...turnOrder.slice(anchor + 1), ...turnOrder.slice(0, anchor + 1)];
      }
    }

    const interleaved: string[] = [];
    let remaining = upcoming.length;
    while (remaining > 0) {
      for (const key of turnOrder) {
        const list = buckets.get(key);
        if (list?.length) {
          interleaved.push(list.shift()!);
          remaining--;
        }
      }
    }

    const finalOrder = [...locked.map((i) => i.task_id), ...interleaved];
    const changed = finalOrder.some((id, idx) => id !== items[idx].task_id);
    return changed ? finalOrder : null;
  }

  private addSingerToRoster(singer: UserProfile): void {
    this._roster.update((roster) => [...roster, singer]);
    if (!this.primaryHostId) this.primaryHostId = singer.id;
    if (!this.activeSingerId()) {
      this._activeSingerId.set(singer.id);
    }
    this.syncPlaybackKey();
  }

  private rememberLastAssignedSinger(singerId: string): void {
    this._lastAssignedSingerId.set(singerId);
    try {
      globalThis.sessionStorage?.setItem(SESSION_LAST_ROUND_ROBIN_KEY, singerId);
    } catch {}
  }

  private updateRoster(
    roster: UserProfile[],
    removedIds: Set<string>,
    unassignSongs = false,
  ): void {
    this._roster.set(roster);
    this._queueAssignments.update((assignments) =>
      Object.fromEntries(
        Object.entries(assignments).map(([taskId, assignment]) => [
          taskId,
          {
            ...assignment,
            primarySingerId: removedIds.has(assignment.primarySingerId ?? '')
              ? unassignSongs
                ? null
                : (roster[0]?.id ?? null)
              : assignment.primarySingerId,
            secondarySingerId: removedIds.has(assignment.secondarySingerId ?? '')
              ? null
              : assignment.secondarySingerId,
            prioritySingerId: removedIds.has(assignment.prioritySingerId ?? '')
              ? null
              : assignment.prioritySingerId,
          },
        ]),
      ),
    );
    if (removedIds.has(this.activeSingerId() ?? '')) {
      this._activeSingerId.set(roster[0]?.id ?? null);
    }
    if (removedIds.has(this._lastAssignedSingerId() ?? '')) {
      this._lastAssignedSingerId.set(null);
    }
    if (removedIds.has(this.duetSingerId() ?? '')) this._duetSingerId.set(null);
    this.syncPlaybackKey();
  }

  private syncPlaybackKey(): void {
    void this.applyActiveKeyToPlayback();
  }

  /**
   * Merges party roster and queue singer assignments synced from Party Remote guests
   * without overwriting untouched local assignments or triggering unnecessary storage churn.
   */
  applyRemotePartySync(payload: {
    roster?: readonly UserProfile[];
    queue_assignments?: Record<string, QueueSingerAssignment>;
  }): void {
    if (Array.isArray(payload.roster)) {
      const current = this._roster();
      const byId = new Map(current.map((s) => [s.id, s]));
      let rosterChanged = false;
      const merged: UserProfile[] = [...current];

      for (const incoming of payload.roster) {
        if (!incoming?.id || !incoming?.name) continue;
        const cleaned: UserProfile = {
          ...incoming,
          voiceCharacter: normalizeVoiceCharacter(incoming.voiceCharacter),
          vocalFormantHz: normalizeVocalFormantHz(incoming.vocalFormantHz),
        };
        const existing = byId.get(cleaned.id);
        if (!existing) {
          merged.push(cleaned);
          byId.set(cleaned.id, cleaned);
          rosterChanged = true;
        } else if (
          existing.name !== cleaned.name ||
          existing.voiceType !== cleaned.voiceType ||
          existing.accentColor !== cleaned.accentColor ||
          existing.avatar !== cleaned.avatar ||
          existing.voiceCharacter !== cleaned.voiceCharacter ||
          existing.isGuest !== cleaned.isGuest ||
          existing.minHz !== cleaned.minHz ||
          existing.maxHz !== cleaned.maxHz ||
          existing.minNote !== cleaned.minNote ||
          existing.maxNote !== cleaned.maxNote ||
          existing.tessituraMinHz !== cleaned.tessituraMinHz ||
          existing.tessituraMaxHz !== cleaned.tessituraMaxHz
        ) {
          const idx = merged.findIndex((s) => s.id === cleaned.id);
          if (idx >= 0) {
            merged[idx] = cleaned;
            byId.set(cleaned.id, cleaned);
            rosterChanged = true;
          }
        }
      }

      if (rosterChanged) {
        this._roster.set(merged);
        if (!this.primaryHostId && merged[0]) {
          this.primaryHostId = merged[0].id;
        }
      }
    }

    if (payload.queue_assignments && typeof payload.queue_assignments === 'object') {
      const current = this._queueAssignments();
      const next: Record<string, QueueSingerAssignment> = {};
      let assignmentsChanged = false;

      for (const [taskId, raw] of Object.entries(payload.queue_assignments)) {
        if (!taskId || !raw) continue;
        const normalized: QueueSingerAssignment = {
          primarySingerId: raw.primarySingerId ?? null,
          secondarySingerId: raw.secondarySingerId ?? null,
          prioritySingerId: raw.prioritySingerId ?? null,
        };
        next[taskId] = normalized;
        const prev = current[taskId];
        if (
          !prev ||
          prev.primarySingerId !== normalized.primarySingerId ||
          prev.secondarySingerId !== normalized.secondarySingerId ||
          prev.prioritySingerId !== normalized.prioritySingerId
        ) {
          assignmentsChanged = true;
        }
      }

      if (Object.keys(current).length !== Object.keys(next).length) {
        assignmentsChanged = true;
      }

      if (assignmentsChanged) {
        this._queueAssignments.set(next);
        const currentTaskId = this.songs.currentQueueTaskId();
        if (currentTaskId && next[currentTaskId]) {
          this.syncPlaybackKey();
        }
      }
    }
  }

  private persistProfilesLocal(): void {
    try {
      globalThis.localStorage?.setItem(
        PROFILE_STORAGE_KEY,
        JSON.stringify(this.savedProfiles().filter((profile) => !profile.isGuest)),
      );
    } catch (error) {
      console.warn('Could not save singer profiles:', error);
    }
  }
}