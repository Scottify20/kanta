import { DestroyRef, Injectable, NgZone, computed, inject, signal } from '@angular/core';

import type {
  ProfileVoiceType,
  UserProfile,
  VocalCharacter,
} from '../../../core/party/party-session.models';
import { DEFAULT_REMOTE_PERMISSIONS } from '../../../core/party/party-remote.models';
import {
  RemoteAdminConfig,
  RemoteAlbumItem,
  RemoteArtistItem,
  RemoteBrowseSort,
  RemoteCollectionPage,
  RemoteConnectionState,
  RemoteGenreItem,
  RemoteLanguageOption,
  RemoteLyricsCandidate,
  RemoteLyricsFilter,
  RemoteMetadataCandidate,
  RemoteNowPlaying,
  RemotePermissionKey,
  RemotePermissionPreset,
  RemotePermissions,
  RemotePlaybackAction,
  RemoteQueueItem,
  RemoteScoreRecap,
  RemoteSessionSnapshot,
  RemoteSongItem,
  RemoteSongMetadataPatch,
  RemoteSongsPage,
  RemoteSourceFilter,
  RemoteToastState,
  UserPermissionOverride,
  remoteSongKey,
} from './remote.models';
import { applyOptimisticCommandToNowPlaying } from './remote-voice-fit.util';
import { parsePartyRemoteQrPayload } from './remote-qr-scan.util';
import { RemoteHapticsService } from './remote-haptics.service';

const TOKEN_STORAGE_KEY = 'kanta.partyRemote.token';
const CLIENT_ID_STORAGE_KEY = 'kanta.partyRemote.clientId';
const SINGER_ID_STORAGE_KEY = 'kanta.partyRemote.singerId';

const SSE_BASE_BACKOFF_MS = 1000;
const SSE_MAX_BACKOFF_MS = 15000;
const TOAST_DURATION_MS = 2800;

const COMMAND_PERMISSION_CLIENT_MAP: Record<RemotePlaybackAction, RemotePermissionKey> = {
  play_pause: 'playback_play_pause',
  skip: 'playback_skip',
  previous: 'playback_skip',
  seek: 'playback_seek',
  key_up: 'singer_key',
  key_down: 'singer_key',
  key_reset: 'singer_key',
  key_set: 'singer_key',
  tempo_set: 'singer_tempo',
  tempo_reset: 'singer_tempo',
  playback_mode_set: 'singer_guide_vocal',
  guide_vocal_toggle: 'singer_guide_vocal',
  guide_vocal_volume: 'singer_guide_vocal',
  guide_auto_duck_toggle: 'singer_guide_vocal',
  guide_source_set: 'singer_guide_vocal',
  guide_backing_volume: 'singer_guide_vocal',
  melody_guide_toggle: 'singer_guide_vocal',
  melody_guide_volume: 'singer_guide_vocal',
  vocal_timbre_mode: 'singer_timbre',
  vocal_formant_set: 'singer_timbre',
  mic_mute_toggle: 'mic_mute',
  mic_monitor_toggle: 'mic_monitor',
  mic_monitor_volume: 'mic_monitor',
  voice_fx_toggle: 'mic_monitor',
  voice_fx_auto_follow_toggle: 'mic_monitor',
  voice_fx_preset_set: 'mic_monitor',
  mix_vocals_volume: 'audio_mix',
  mix_backing_volume: 'audio_mix',
  mix_instrumental_volume: 'audio_mix',
  mix_instrument_stem_volume: 'audio_mix',
  mix_boost_db: 'audio_mix',
  mix_vocal_pocket: 'audio_mix',
  lyrics_script_toggle: 'lyrics_controls',
  lyrics_size_step: 'lyrics_controls',
  lyrics_color_mode_set: 'lyrics_controls',
  pitch_guide_mode_set: 'lyrics_controls',
  scoring_toggle: 'lyrics_controls',
  recap_dismiss: 'playback_play_pause',
  recap_next: 'playback_skip',
  recap_pause_timer: 'playback_play_pause',
  host_ui_scale_set: 'host_ui_scale',
  party_round_robin_toggle: 'party_manage',
  party_auto_key_toggle: 'singer_key',
};

function readStorage(store: 'session' | 'local', key: string): string | null {
  try {
    const target = store === 'session' ? globalThis.sessionStorage : globalThis.localStorage;
    return target?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(store: 'session' | 'local', key: string, value: string | null): void {
  try {
    const target = store === 'session' ? globalThis.sessionStorage : globalThis.localStorage;
    if (!target) return;
    if (value === null) target.removeItem(key);
    else target.setItem(key, value);
  } catch {
    // ignore private browsing quota errors
  }
}

function generateClientId(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return `guest-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

@Injectable({ providedIn: 'root' })
export class RemoteApiService {
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  private readonly haptics = inject(RemoteHapticsService);

  readonly connectionState = signal<RemoteConnectionState>('connecting');
  readonly session = signal<RemoteSessionSnapshot | null>(null);
  readonly currentSinger = signal<UserProfile | null>(null);

  // Root-mounted modal & bottom sheet state
  readonly onboardingOpen = signal(false);
  readonly hostSheetOpen = signal(false);
  readonly rangeEditorOpen = signal(false);
  readonly profileEditorOpen = signal(false);
  readonly qrScannerOpen = signal(false);
  readonly metadataEditorSong = signal<RemoteSongItem | null>(null);
  readonly metadataEditorInitialTab = signal<'metadata' | 'lyrics'>('metadata');
  readonly toast = signal<RemoteToastState | null>(null);

  /** Emits the latest updated song after remote metadata editing so Browse updates in-place. */
  readonly lastEditedMetadata = signal<{
    oldKey: string;
    song: RemoteSongItem;
  } | null>(null);

  readonly pendingQueueKeys = signal<ReadonlySet<string>>(new Set());
  readonly recentlyQueuedKeys = signal<ReadonlySet<string>>(new Set());
  readonly removingTaskIds = signal<ReadonlySet<string>>(new Set());
  readonly pendingCommand = signal<RemotePlaybackAction | null>(null);

  readonly permissionMode = computed(() => this.session()?.permission_mode ?? 'full');
  readonly permissionPreset = computed<RemotePermissionPreset>(
    () => this.session()?.permission_preset ?? 'basic',
  );
  readonly effectivePermissions = computed<RemotePermissions>(
    () => this.session()?.effective_permissions ?? DEFAULT_REMOTE_PERMISSIONS,
  );
  readonly hostProfileId = computed<string | null>(() => this.session()?.host_profile_id ?? null);
  readonly hasHostPin = computed<boolean>(() => this.session()?.has_host_pin === true);
  readonly hostUnlocked = computed<boolean>(() => this.session()?.host_unlocked === true);
  readonly adminConfig = computed<RemoteAdminConfig | null>(
    () => this.session()?.admin_config ?? null,
  );

  readonly isHostProfileLocked = computed(
    () => Boolean(this.hostProfileId() && !this.hostUnlocked()),
  );

  readonly isFullRemote = computed(() => {
    const p = this.effectivePermissions();
    return Boolean(
      p.playback_play_pause ||
        p.playback_skip ||
        p.singer_key ||
        p.singer_guide_vocal ||
        p.mic_mute,
    );
  });

  readonly queueLimit = computed(() => this.session()?.queue_limit_per_guest ?? 0);
  readonly roundRobinEnabled = computed(() => this.session()?.round_robin_enabled === true);
  readonly autoAdjustKey = computed(() => this.session()?.auto_adjust_key !== false);
  readonly queue = computed<RemoteQueueItem[]>(() => this.session()?.queue ?? []);
  readonly nowPlaying = computed<RemoteNowPlaying | null>(
    () => this.session()?.now_playing ?? null,
  );
  readonly activeRecap = computed<RemoteScoreRecap | null>(
    () => this.session()?.active_recap ?? null,
  );
  readonly dismissedRecapId = signal<string | null>(null);
  readonly visibleRecap = computed<RemoteScoreRecap | null>(() => {
    const recap = this.activeRecap();
    if (!recap) return null;
    if (this.dismissedRecapId() === recap.id) return null;
    return recap;
  });
  readonly savedProfiles = computed<UserProfile[]>(() => this.session()?.saved_profiles ?? []);
  readonly roster = computed<UserProfile[]>(() => this.session()?.roster ?? []);
  readonly allSingers = computed<UserProfile[]>(() => {
    const map = new Map<string, UserProfile>();
    for (const s of this.roster()) map.set(s.id, s);
    for (const s of this.savedProfiles()) {
      if (!map.has(s.id)) map.set(s.id, s);
    }
    return Array.from(map.values());
  });
  readonly upNextCount = computed(() => this.queue().filter((q) => !q.is_now_playing).length);

  private token = '';
  private clientId = '';
  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private toastSeq = 0;
  private destroyed = false;

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') {
      void this.resyncOnWake();
    }
  };

  private readonly onOnline = (): void => {
    void this.resyncOnWake();
  };

  constructor() {
    this.bootstrapIdentity();

    this.ngZone.runOutsideAngular(() => {
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', this.onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('online', this.onOnline);
      }
    });

    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.closeStream();
      if (this.toastTimer) clearTimeout(this.toastTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', this.onOnline);
      }
    });
  }

  hasPermission(key: RemotePermissionKey): boolean {
    if (this.hostUnlocked()) return true;
    return this.effectivePermissions()[key] === true;
  }

  async init(): Promise<void> {
    if (!this.token) {
      this.connectionState.set('revoked');
      return;
    }

    this.connectionState.set('connecting');
    const authOk = await this.authenticateCookie();
    if (!authOk) return;

    const loaded = await this.fetchSessionSnapshot();
    if (!loaded) return;

    this.restoreRememberedSinger(loaded);
    if (!this.currentSinger()) {
      this.onboardingOpen.set(true);
    }

    this.connectionState.set('ready');
    this.openStream();
  }

  async retryConnection(): Promise<void> {
    this.reconnectAttempt = 0;
    await this.init();
  }

  openQrScanner(): void {
    this.qrScannerOpen.set(true);
  }

  closeQrScanner(): void {
    this.qrScannerOpen.set(false);
  }

  dismissRecapLocally(): void {
    const recap = this.activeRecap();
    if (recap) {
      this.dismissedRecapId.set(recap.id);
    }
  }

  async reconnectWithToken(newToken: string): Promise<boolean> {
    const cleanToken = newToken.trim();
    if (!cleanToken) return false;

    this.closeStream();
    this.reconnectAttempt = 0;
    this.token = cleanToken;
    writeStorage('session', TOKEN_STORAGE_KEY, cleanToken);

    await this.init();
    const ok = this.connectionState() === 'ready';
    if (ok) {
      this.qrScannerOpen.set(false);
    }
    return ok;
  }

  async applyScannedQrPayload(raw: string): Promise<{ ok: boolean; error?: string }> {
    const currentOrigin = typeof window !== 'undefined' ? window.location.origin : undefined;
    const parsed = parsePartyRemoteQrPayload(raw, currentOrigin);
    if (!parsed) {
      return {
        ok: false,
        error: 'That QR code is not a Kanta Party Remote link. Scan the QR code shown in Kanta.',
      };
    }

    if (parsed.sameOrigin || parsed.targetUrl === null) {
      const ok = await this.reconnectWithToken(parsed.token);
      if (ok) {
        this.haptics.confirm();
        this.showToast('Reconnected to Kanta', 'success');
        return { ok: true };
      }
      return {
        ok: false,
        error:
          'Could not connect with that code. Make sure Party Remote is on and scan the latest QR code.',
      };
    }

    this.qrScannerOpen.set(false);
    if (typeof window !== 'undefined') {
      window.location.assign(parsed.targetUrl);
    }
    return { ok: true };
  }

  coverSrc(url: string | null | undefined): string | null {
    if (!url) return null;
    if (!this.token) return url;
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}t=${encodeURIComponent(this.token)}`;
  }

  showToast(message: string, kind: 'success' | 'error' | 'info' = 'info'): void {
    if (kind === 'error') {
      this.haptics.warning();
    }
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toast.set({ id: ++this.toastSeq, kind, message });
    this.toastTimer = setTimeout(() => {
      this.toast.set(null);
      this.toastTimer = null;
    }, TOAST_DURATION_MS);
  }

  openSingerPicker(): void {
    this.onboardingOpen.set(true);
  }

  closeSingerPicker(): void {
    if (this.currentSinger()) {
      this.onboardingOpen.set(false);
    }
  }

  openHostSheet(): void {
    this.hostSheetOpen.set(true);
  }

  closeHostSheet(): void {
    this.hostSheetOpen.set(false);
  }

  openRangeEditor(): void {
    if (!this.currentSinger()) {
      this.onboardingOpen.set(true);
      return;
    }
    this.rangeEditorOpen.set(true);
  }

  closeRangeEditor(): void {
    this.rangeEditorOpen.set(false);
  }

  openProfileEditor(): void {
    if (!this.currentSinger()) {
      this.onboardingOpen.set(true);
      return;
    }
    this.profileEditorOpen.set(true);
  }

  closeProfileEditor(): void {
    this.profileEditorOpen.set(false);
  }

  openMetadataEditor(song: RemoteSongItem, tab: 'metadata' | 'lyrics' = 'metadata'): void {
    if (!this.hasPermission('catalog_edit_metadata')) {
      this.showToast('Editing song metadata & lyrics requires permission from the host.', 'info');
      return;
    }
    this.metadataEditorInitialTab.set(tab);
    this.metadataEditorSong.set(song);
  }

  closeMetadataEditor(): void {
    this.metadataEditorSong.set(null);
  }

  async joinAsProfile(profileId: string): Promise<boolean> {
    try {
      const res = await this.apiFetch<{ client_id: string; singer: UserProfile }>('/rapi/join', {
        method: 'POST',
        body: JSON.stringify({
          client_id: this.clientId,
          profile_id: profileId,
        }),
      });
      this.applyJoinedSinger(res.client_id, res.singer);
      return true;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not join session.'), 'error');
      return false;
    }
  }

  async joinAsGuest(
    guestName: string,
    voiceType: ProfileVoiceType,
    accentColor: string,
  ): Promise<boolean> {
    try {
      const res = await this.apiFetch<{ client_id: string; singer: UserProfile }>('/rapi/join', {
        method: 'POST',
        body: JSON.stringify({
          client_id: this.clientId,
          guest_name: guestName.trim(),
          voice_type: voiceType,
          accent_color: accentColor,
        }),
      });
      this.applyJoinedSinger(res.client_id, res.singer);
      return true;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not join as guest.'), 'error');
      return false;
    }
  }

  async unlockHost(pin: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.apiFetch<{ host_unlocked: boolean }>('/rapi/host-auth', {
        method: 'POST',
        body: JSON.stringify({ pin: pin.trim(), client_id: this.clientId }),
      });
      await this.fetchSessionSnapshot();
      this.haptics.confirm();
      this.showToast('Host controls unlocked', 'success');
      return { ok: true };
    } catch (err) {
      const msg = this.errorMessage(err, 'Incorrect Host PIN.');
      return { ok: false, error: msg };
    }
  }

  async lockHost(): Promise<void> {
    try {
      await this.apiFetch('/rapi/host-lock', { method: 'POST' });
      const snap = await this.fetchSessionSnapshot();
      // If user was signed in as the designated Host profile, clear their active singer and ask to pick another
      if (snap?.host_profile_id && this.currentSinger()?.id === snap.host_profile_id) {
        this.currentSinger.set(null);
        writeStorage('session', SINGER_ID_STORAGE_KEY, null);
        this.onboardingOpen.set(true);
      }
      this.showToast('Host mode locked', 'info');
    } catch {
      // ignore
    }
  }

  async updateAdminPermissions(patch: {
    permission_preset?: RemotePermissionPreset;
    permissions?: Partial<RemotePermissions>;
    user_permissions?: Record<string, UserPermissionOverride | null>;
    queue_limit_per_guest?: number;
  }): Promise<boolean> {
    try {
      await this.apiFetch('/rapi/admin/permissions', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      await this.fetchSessionSnapshot();
      return true;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not update permissions.'), 'error');
      return false;
    }
  }

  async updateVocalRange(payload: {
    singer_id: string;
    min_note: string;
    max_note: string;
    tessitura_min_note?: string | null;
    tessitura_max_note?: string | null;
  }): Promise<boolean> {
    try {
      const res = await this.apiFetch<{ singer: UserProfile }>('/rapi/profile/range', {
        method: 'PATCH',
        body: JSON.stringify({
          ...payload,
          actor_name: this.currentSinger()?.name ?? undefined,
        }),
      });
      if (this.currentSinger()?.id === res.singer.id) {
        this.currentSinger.set(res.singer);
      }
      await this.fetchSessionSnapshot();
      this.showToast(`Vocal range saved (${payload.min_note}–${payload.max_note})`, 'success');
      return true;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not save vocal range.'), 'error');
      return false;
    }
  }

  async updateSingerProfile(payload: {
    singer_id: string;
    name?: string;
    accent_color?: string;
    avatar?: string | null;
    voice_character?: VocalCharacter;
  }): Promise<boolean> {
    try {
      const body: Record<string, unknown> = {
        singer_id: payload.singer_id,
        actor_name: this.currentSinger()?.name ?? undefined,
      };
      if (payload.name !== undefined) body['name'] = payload.name;
      if (payload.accent_color !== undefined) body['accent_color'] = payload.accent_color;
      if (payload.avatar !== undefined) body['avatar'] = payload.avatar ?? '';
      if (payload.voice_character !== undefined) body['voice_character'] = payload.voice_character;

      const res = await this.apiFetch<{ singer: UserProfile }>('/rapi/profile', {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      if (this.currentSinger()?.id === res.singer.id) {
        this.currentSinger.set(res.singer);
      }
      await this.fetchSessionSnapshot();
      this.showToast('Profile saved', 'success');
      return true;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not update profile.'), 'error');
      return false;
    }
  }

  async promoteGuestProfile(singerId: string): Promise<boolean> {
    try {
      const res = await this.apiFetch<{ singer: UserProfile }>('/rapi/profile/promote', {
        method: 'POST',
        body: JSON.stringify({
          singer_id: singerId,
          actor_name: this.currentSinger()?.name ?? 'Host',
        }),
      });
      await this.fetchSessionSnapshot();
      this.showToast(`Saved ${res.singer.name} as a household profile`, 'success');
      return true;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not promote profile.'), 'error');
      return false;
    }
  }

  async fetchLanguages(): Promise<RemoteLanguageOption[]> {
    try {
      const res = await this.apiFetch<{ languages: (RemoteLanguageOption | string)[] }>(
        '/rapi/languages',
      );
      if (!Array.isArray(res.languages)) return [];
      return res.languages
        .map((item) =>
          typeof item === 'string'
            ? { language: item, count: 0 }
            : { language: String(item.language ?? ''), count: Number(item.count ?? 0) },
        )
        .filter((item) => Boolean(item.language));
    } catch {
      return [];
    }
  }

  async fetchSongsPage(
    params: {
      q?: string;
      offset?: number;
      limit?: number;
      sort?: RemoteBrowseSort;
      lyrics_filter?: RemoteLyricsFilter;
      source_filter?: RemoteSourceFilter;
      natural_fit?: boolean;
      language?: string;
    },
    signal?: AbortSignal,
  ): Promise<RemoteSongsPage> {
    const query = new URLSearchParams();
    query.set('offset', String(params.offset ?? 0));
    query.set('limit', String(params.limit ?? 40));
    query.set('sort', params.sort ?? 'az');
    query.set('lyrics_filter', params.lyrics_filter ?? 'all');
    query.set('source_filter', params.source_filter ?? 'all');
    if (params.language?.trim()) query.set('language', params.language.trim());
    if (params.q?.trim()) query.set('q', params.q.trim());

    const singer = this.currentSinger();
    const needsRange = params.sort === 'best-fit' || params.natural_fit === true;
    if (singer && needsRange) {
      if (singer.minHz) query.set('singer_min_hz', String(singer.minHz));
      if (singer.maxHz) query.set('singer_max_hz', String(singer.maxHz));
      if (singer.tessituraMaxHz) {
        query.set('singer_tessitura_max_hz', String(singer.tessituraMaxHz));
      }
      if (params.natural_fit) query.set('natural_fit', 'true');
    }

    return this.apiFetch<RemoteSongsPage>(`/rapi/songs?${query.toString()}`, { signal });
  }

  async fetchArtistsPage(
    params: { q?: string; offset?: number; limit?: number; sort?: string },
    signal?: AbortSignal,
  ): Promise<RemoteCollectionPage<RemoteArtistItem>> {
    const query = new URLSearchParams({
      offset: String(params.offset ?? 0),
      limit: String(params.limit ?? 40),
      sort: params.sort ?? 'az',
    });
    if (params.q?.trim()) query.set('q', params.q.trim());
    return this.apiFetch<RemoteCollectionPage<RemoteArtistItem>>(
      `/rapi/artists?${query.toString()}`,
      { signal },
    );
  }

  async fetchAlbumsPage(
    params: { q?: string; offset?: number; limit?: number; sort?: string },
    signal?: AbortSignal,
  ): Promise<RemoteCollectionPage<RemoteAlbumItem>> {
    const query = new URLSearchParams({
      offset: String(params.offset ?? 0),
      limit: String(params.limit ?? 40),
      sort: params.sort ?? 'az',
    });
    if (params.q?.trim()) query.set('q', params.q.trim());
    return this.apiFetch<RemoteCollectionPage<RemoteAlbumItem>>(
      `/rapi/albums?${query.toString()}`,
      { signal },
    );
  }

  async fetchGenresPage(
    params: { q?: string; offset?: number; limit?: number; sort?: string },
    signal?: AbortSignal,
  ): Promise<RemoteCollectionPage<RemoteGenreItem>> {
    const query = new URLSearchParams({
      offset: String(params.offset ?? 0),
      limit: String(params.limit ?? 40),
      sort: params.sort ?? 'az',
    });
    if (params.q?.trim()) query.set('q', params.q.trim());
    return this.apiFetch<RemoteCollectionPage<RemoteGenreItem>>(
      `/rapi/genres?${query.toString()}`,
      { signal },
    );
  }

  async fetchGroupSongs(
    kind: 'artist' | 'album' | 'genre',
    key: string,
    signalOrOpts?: AbortSignal | { artist?: string; album?: string; signal?: AbortSignal },
  ): Promise<RemoteSongItem[]> {
    const query = new URLSearchParams({ kind });
    let signal: AbortSignal | undefined;
    if (signalOrOpts && 'aborted' in signalOrOpts) {
      signal = signalOrOpts;
    } else if (signalOrOpts) {
      signal = signalOrOpts.signal;
      if (signalOrOpts.artist) query.set('artist', signalOrOpts.artist);
      if (signalOrOpts.album) query.set('album', signalOrOpts.album);
    }
    if (key) query.set('key', key);
    const res = await this.apiFetch<{ items: RemoteSongItem[] }>(
      `/rapi/group-songs?${query.toString()}`,
      { signal },
    );
    return res.items ?? [];
  }

  async searchSongMetadata(song: RemoteSongItem): Promise<RemoteMetadataCandidate[]> {
    const res = await this.apiFetch<{ candidates: RemoteMetadataCandidate[] }>(
      '/rapi/songs/metadata/search',
      {
        method: 'POST',
        body: JSON.stringify({
          artist: song.display_artist || song.artist,
          album: song.display_album || song.album,
          title: song.display_title || song.title,
          duration_seconds: song.duration_seconds ?? null,
          limit: 8,
        }),
      },
    );
    return res.candidates ?? [];
  }

  async updateSongMetadata(
    targetSong: RemoteSongItem,
    patch: RemoteSongMetadataPatch,
  ): Promise<RemoteSongItem | null> {
    try {
      const oldKey = remoteSongKey(targetSong);
      const res = await this.apiFetch<{ song: RemoteSongItem }>('/rapi/songs/metadata', {
        method: 'PATCH',
        body: JSON.stringify({
          target_artist: targetSong.artist,
          target_album: targetSong.album,
          target_title: targetSong.title,
          ...patch,
          actor_name: this.currentSinger()?.name ?? 'Host',
        }),
      });
      this.lastEditedMetadata.set({ oldKey, song: res.song });
      this.showToast(`Updated “${res.song.display_title}”`, 'success');
      return res.song;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not update song metadata.'), 'error');
      return null;
    }
  }

  async searchSongLyrics(
    song: RemoteSongItem,
    mode: 'auto' | 'ttml' | 'lrc' = 'auto',
  ): Promise<RemoteLyricsCandidate[]> {
    const res = await this.apiFetch<{ candidates: RemoteLyricsCandidate[] }>(
      '/rapi/songs/lyrics/search',
      {
        method: 'POST',
        body: JSON.stringify({
          target_artist: song.artist,
          target_album: song.album,
          target_title: song.title,
          mode,
        }),
      },
    );
    return res.candidates ?? [];
  }

  async applySongLyrics(
    targetSong: RemoteSongItem,
    format: 'ttml' | 'lrc',
    content: string,
  ): Promise<RemoteSongItem | null> {
    try {
      const oldKey = remoteSongKey(targetSong);
      const res = await this.apiFetch<{ song: RemoteSongItem }>('/rapi/songs/lyrics/apply', {
        method: 'PUT',
        body: JSON.stringify({
          target_artist: targetSong.artist,
          target_album: targetSong.album,
          target_title: targetSong.title,
          format,
          content,
          actor_name: this.currentSinger()?.name ?? undefined,
        }),
      });
      this.lastEditedMetadata.set({ oldKey, song: res.song });
      this.showToast(`Lyrics applied to “${res.song.display_title}”`, 'success');
      return res.song;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not apply lyrics.'), 'error');
      return null;
    }
  }

  async autoSyncSongLyrics(
    targetSong: RemoteSongItem,
  ): Promise<{ applied: boolean; offset_ms?: number; confidence?: number; reason?: string; song?: RemoteSongItem } | null> {
    try {
      const oldKey = remoteSongKey(targetSong);
      const res = await this.apiFetch<{
        applied: boolean;
        offset_ms?: number;
        confidence?: number;
        reason?: string;
        song?: RemoteSongItem;
      }>('/rapi/songs/lyrics/auto-sync', {
        method: 'POST',
        body: JSON.stringify({
          target_artist: targetSong.artist,
          target_album: targetSong.album,
          target_title: targetSong.title,
          force: true,
          actor_name: this.currentSinger()?.name ?? undefined,
        }),
      });
      if (res.song) {
        this.lastEditedMetadata.set({ oldKey, song: res.song });
      }
      if (res.applied) {
        const sec = ((res.offset_ms ?? 0) / 1000).toFixed(2);
        this.showToast(`Auto-synced lyrics (${(res.offset_ms ?? 0) > 0 ? '+' : ''}${sec}s)`, 'success');
      } else {
        this.showToast(res.reason || 'Lyrics timing already accurate', 'info');
      }
      return res;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not auto-sync lyrics.'), 'error');
      return null;
    }
  }

  async reconcileSongMidiLyrics(
    targetSong: RemoteSongItem,
  ): Promise<{ song?: RemoteSongItem; status?: string; updated?: boolean } | null> {
    try {
      const oldKey = remoteSongKey(targetSong);
      const res = await this.apiFetch<{ song?: RemoteSongItem; status?: string; updated?: boolean }>(
        '/rapi/songs/lyrics/reconcile-midi',
        {
          method: 'POST',
          body: JSON.stringify({
            target_artist: targetSong.artist,
            target_album: targetSong.album,
            target_title: targetSong.title,
            fetch_if_missing: true,
            actor_name: this.currentSinger()?.name ?? undefined,
          }),
        },
      );
      if (res.song) {
        this.lastEditedMetadata.set({ oldKey, song: res.song });
      }
      this.showToast('Synced MIDI lyrics timeline', 'success');
      return res;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not sync MIDI lyrics.'), 'error');
      return null;
    }
  }

  async queueSong(
    song: RemoteSongItem,
    options?: { primarySingerId?: string | null; secondarySingerId?: string | null },
  ): Promise<string | null> {
    const singer = this.currentSinger();
    if (!singer) {
      this.onboardingOpen.set(true);
      return null;
    }
    if (!this.hasPermission('queue_add')) {
      this.showToast('Queueing is disabled by the host.', 'info');
      return null;
    }

    const key = remoteSongKey(song);
    if (this.pendingQueueKeys().has(key)) return null;

    this.pendingQueueKeys.update((set) => new Set([...set, key]));
    const prevSession = this.session();

    try {
      const primaryId =
        options && 'primarySingerId' in options ? options.primarySingerId : singer.id;
      const secondaryId = options?.secondarySingerId ?? null;
      const res = await this.apiFetch<{ task_id?: string }>('/rapi/queue', {
        method: 'POST',
        body: JSON.stringify({
          artist: song.artist,
          album: song.album,
          title: song.title,
          singer_id: primaryId || null,
          secondary_singer_id: secondaryId || null,
          actor_name: singer.name,
          client_id: this.clientId,
        }),
      });
      this.recentlyQueuedKeys.update((set) => new Set([...set, key]));
      this.showToast(`Queued “${song.display_title}”`, 'success');
      setTimeout(() => {
        this.recentlyQueuedKeys.update((set) => {
          const next = new Set(set);
          next.delete(key);
          return next;
        });
      }, 2400);
      return res.task_id ?? 'queued';
    } catch (err) {
      if (prevSession) this.session.set(prevSession);
      this.showToast(this.errorMessage(err, 'Could not queue song.'), 'error');
      return null;
    } finally {
      this.pendingQueueKeys.update((set) => {
        const next = new Set(set);
        next.delete(key);
        return next;
      });
    }
  }

  async reassignQueueItem(
    taskId: string,
    payload: {
      primary_singer_id: string | null;
      secondary_singer_id?: string | null;
      priority_singer_id?: string | null;
    },
  ): Promise<boolean> {
    try {
      await this.apiFetch(`/rapi/queue/${encodeURIComponent(taskId)}/assignment`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...payload,
          actor_name: this.currentSinger()?.name ?? 'Host',
        }),
      });
      this.showToast('Singer assignment updated', 'success');
      return true;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not reassign song.'), 'error');
      return false;
    }
  }

  async moveQueueItem(taskId: string, direction: 'up' | 'down' | 'play_next'): Promise<boolean> {
    try {
      await this.apiFetch(`/rapi/queue/${encodeURIComponent(taskId)}/move`, {
        method: 'POST',
        body: JSON.stringify({
          direction,
          actor_name: this.currentSinger()?.name ?? 'Host',
        }),
      });
      if (direction === 'play_next') {
        this.showToast('Moved to Play Next', 'info');
      }
      return true;
    } catch (err) {
      this.showToast(this.errorMessage(err, 'Could not reorder queue.'), 'error');
      return false;
    }
  }

  async reorderQueue(taskIds: string[]): Promise<boolean> {
    const prevSession = this.session();
    if (prevSession) {
      const byId = new Map(prevSession.queue.map((q) => [q.task_id, q]));
      const reordered = taskIds
        .map((id) => byId.get(id))
        .filter((item): item is RemoteQueueItem => Boolean(item))
        .map((item, idx) => ({ ...item, position: idx + 1 }));
      this.session.set({ ...prevSession, queue: reordered });
    }

    try {
      await this.apiFetch('/rapi/queue/reorder', {
        method: 'PATCH',
        body: JSON.stringify({
          task_ids: taskIds,
          actor_name: this.currentSinger()?.name ?? 'Host',
        }),
      });
      return true;
    } catch (err) {
      if (prevSession) this.session.set(prevSession);
      this.showToast(this.errorMessage(err, 'Could not reorder queue.'), 'error');
      return false;
    }
  }

  async removeQueueItem(item: RemoteQueueItem): Promise<boolean> {
    if (!item.can_remove || this.removingTaskIds().has(item.task_id)) return false;

    const prevSession = this.session();
    this.removingTaskIds.update((set) => new Set([...set, item.task_id]));

    if (prevSession) {
      this.session.set({
        ...prevSession,
        queue: prevSession.queue
          .filter((q) => q.task_id !== item.task_id)
          .map((q, idx) => ({ ...q, position: idx + 1 })),
      });
    }

    try {
      const singer = this.currentSinger();
      const params = new URLSearchParams();
      if (singer?.id) params.set('singer_id', singer.id);
      if (singer?.name) params.set('actor_name', singer.name);
      const qs = params.toString() ? `?${params.toString()}` : '';
      await this.apiFetch(`/rapi/queue/${encodeURIComponent(item.task_id)}${qs}`, {
        method: 'DELETE',
      });
      this.showToast(`Removed “${item.title}”`, 'info');
      return true;
    } catch (err) {
      if (prevSession) this.session.set(prevSession);
      this.showToast(this.errorMessage(err, 'Could not remove song.'), 'error');
      return false;
    } finally {
      this.removingTaskIds.update((set) => {
        const next = new Set(set);
        next.delete(item.task_id);
        return next;
      });
    }
  }

  async sendCommand(
    action: RemotePlaybackAction,
    payload?: Record<string, unknown>,
  ): Promise<boolean> {
    const permKey = COMMAND_PERMISSION_CLIENT_MAP[action];
    if (permKey && !this.hasPermission(permKey)) {
      this.showToast('This control is disabled by the host.', 'info');
      return false;
    }

    const prevSession = this.session();
    this.pendingCommand.set(action);

    if (prevSession) {
      const nextSession: RemoteSessionSnapshot = {
        ...prevSession,
        now_playing: applyOptimisticCommandToNowPlaying(
          prevSession.now_playing,
          action,
          Date.now(),
          payload,
        ),
      };
      if (action === 'party_round_robin_toggle') {
        nextSession.round_robin_enabled = !prevSession.round_robin_enabled;
      } else if (action === 'party_auto_key_toggle') {
        nextSession.auto_adjust_key = !prevSession.auto_adjust_key;
      }
      this.session.set(nextSession);
    }

    try {
      const singer = this.currentSinger();
      await this.apiFetch('/rapi/command', {
        method: 'POST',
        body: JSON.stringify({
          action,
          payload: payload ?? {},
          actor_name: singer?.name ?? 'Guest',
          singer_id: singer?.id ?? null,
          client_id: this.clientId,
        }),
      });
      return true;
    } catch (err) {
      if (prevSession) this.session.set(prevSession);
      this.showToast(this.errorMessage(err, 'Control unavailable.'), 'error');
      return false;
    } finally {
      if (this.pendingCommand() === action) {
        this.pendingCommand.set(null);
      }
    }
  }

  private bootstrapIdentity(): void {
    const storedClient = readStorage('local', CLIENT_ID_STORAGE_KEY);
    this.clientId = storedClient || generateClientId();
    writeStorage('local', CLIENT_ID_STORAGE_KEY, this.clientId);

    let urlToken: string | null = null;
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const t = params.get('t')?.trim();
      if (t) {
        urlToken = t;
        params.delete('t');
        const nextQs = params.toString();
        const cleanUrl = `${window.location.pathname}${nextQs ? `?${nextQs}` : ''}${window.location.hash}`;
        try {
          window.history.replaceState(null, '', cleanUrl);
        } catch {
          // ignore
        }
      }
    }

    if (urlToken) {
      this.token = urlToken;
      writeStorage('session', TOKEN_STORAGE_KEY, urlToken);
    } else {
      this.token = readStorage('session', TOKEN_STORAGE_KEY) || '';
    }
  }

  private applyJoinedSinger(clientId: string, singer: UserProfile): void {
    this.clientId = clientId;
    writeStorage('local', CLIENT_ID_STORAGE_KEY, clientId);
    writeStorage('session', SINGER_ID_STORAGE_KEY, singer.id);
    this.currentSinger.set(singer);
    this.onboardingOpen.set(false);
    this.showToast(`Signed in as ${singer.name}`, 'success');
    this.closeStream();
    this.openStream();
    void this.fetchSessionSnapshot();
  }

  private restoreRememberedSinger(snapshot: RemoteSessionSnapshot): void {
    const rememberedId = readStorage('session', SINGER_ID_STORAGE_KEY);
    if (!rememberedId) return;
    if (snapshot.host_profile_id === rememberedId && !snapshot.host_unlocked) {
      writeStorage('session', SINGER_ID_STORAGE_KEY, null);
      return;
    }
    const match =
      snapshot.roster.find((s) => s.id === rememberedId) ??
      snapshot.saved_profiles.find((s) => s.id === rememberedId) ??
      null;
    if (match) {
      this.currentSinger.set(match);
    }
  }

  private async authenticateCookie(): Promise<boolean> {
    try {
      await this.apiFetch('/rapi/auth', {
        method: 'POST',
        body: JSON.stringify({ token: this.token }),
      });
      return true;
    } catch (err) {
      if (this.isRevokedError(err)) {
        this.markRevoked();
      } else {
        this.connectionState.set('offline');
      }
      return false;
    }
  }

  async fetchSessionSnapshot(): Promise<RemoteSessionSnapshot | null> {
    try {
      const singerId = this.currentSinger()?.id ?? readStorage('session', SINGER_ID_STORAGE_KEY);
      const qs = singerId ? `?singer_id=${encodeURIComponent(singerId)}` : '';
      const snap = await this.apiFetch<RemoteSessionSnapshot>(`/rapi/session${qs}`);
      this.session.set(snap);
      this.syncCurrentSingerFromSnapshot(snap);
      return snap;
    } catch (err) {
      if (this.isRevokedError(err)) {
        this.markRevoked();
      } else if (this.connectionState() !== 'revoked') {
        this.connectionState.set('offline');
      }
      return null;
    }
  }

  private syncCurrentSingerFromSnapshot(snap: RemoteSessionSnapshot): void {
    const cur = this.currentSinger();
    if (!cur) return;
    if (snap.host_profile_id && cur.id === snap.host_profile_id && !snap.host_unlocked) {
      this.currentSinger.set(null);
      writeStorage('session', SINGER_ID_STORAGE_KEY, null);
      return;
    }
    const updated =
      snap.roster.find((s) => s.id === cur.id) ??
      snap.saved_profiles.find((s) => s.id === cur.id) ??
      null;
    if (updated) {
      this.currentSinger.set(updated);
    }
  }

  private async resyncOnWake(): Promise<void> {
    if (this.destroyed || !this.token || this.connectionState() === 'revoked') return;
    const snap = await this.fetchSessionSnapshot();
    if (!snap) return;
    this.connectionState.set('ready');
    this.reconnectAttempt = 0;
    this.closeStream();
    this.openStream();
  }

  private openStream(): void {
    if (this.destroyed || this.eventSource || !this.token || typeof EventSource === 'undefined') {
      return;
    }
    this.clearReconnectTimer();

    const params = new URLSearchParams({
      t: this.token,
      client_id: this.clientId,
    });
    const singer = this.currentSinger();
    if (singer) {
      params.set('singer_id', singer.id);
      params.set('singer_name', singer.name);
    }

    this.ngZone.runOutsideAngular(() => {
      const es = new EventSource(`/rapi/stream?${params.toString()}`);
      this.eventSource = es;

      es.addEventListener('open', () => {
        this.reconnectAttempt = 0;
        this.connectionState.set('ready');
      });

      es.addEventListener('state', (event: MessageEvent<string>) => {
        try {
          const snap = JSON.parse(event.data) as RemoteSessionSnapshot;
          this.reconnectAttempt = 0;
          this.session.set(snap);
          this.syncCurrentSingerFromSnapshot(snap);
          if (this.connectionState() !== 'ready') {
            this.connectionState.set('ready');
          }
        } catch {
          // ignore malformed SSE frame
        }
      });

      es.addEventListener('revoked', () => {
        this.markRevoked();
      });

      es.addEventListener('error', () => {
        if (this.eventSource !== es) return;
        es.close();
        this.eventSource = null;
        if (this.destroyed || this.connectionState() === 'revoked') return;

        this.connectionState.set('reconnecting');
        const backoff = Math.min(
          SSE_MAX_BACKOFF_MS,
          Math.round(SSE_BASE_BACKOFF_MS * Math.pow(1.8, this.reconnectAttempt)),
        );
        const jitter = Math.round(Math.random() * 400);
        this.reconnectAttempt += 1;

        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.destroyed || this.connectionState() === 'revoked') return;
          void this.fetchSessionSnapshot().then((snap) => {
            if (snap) {
              this.connectionState.set('ready');
              this.openStream();
            } else if (this.connectionState() !== 'revoked') {
              this.openStream();
            }
          });
        }, backoff + jitter);
      });
    });
  }

  private closeStream(): void {
    this.clearReconnectTimer();
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private markRevoked(): void {
    this.closeStream();
    this.connectionState.set('revoked');
    this.onboardingOpen.set(false);
    this.hostSheetOpen.set(false);
    this.rangeEditorOpen.set(false);
    this.profileEditorOpen.set(false);
    this.metadataEditorSong.set(null);
  }

  private async apiFetch<T = unknown>(url: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers ?? {});
    headers.set('X-Party-Token', this.token);
    headers.set('X-Party-Client-Id', this.clientId);
    const singerId = this.currentSinger()?.id ?? readStorage('session', SINGER_ID_STORAGE_KEY);
    if (singerId) {
      headers.set('X-Party-Singer-Id', singerId);
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(url, {
      ...init,
      headers,
      credentials: 'same-origin',
    });

    // Note: /rapi/host-auth returns 401 on wrong PIN (NOT a revoked session!)
    if (res.status === 401 && !url.startsWith('/rapi/host-auth')) {
      const err = new Error('session_revoked') as Error & { status?: number };
      err.status = 401;
      throw err;
    }

    if (!res.ok) {
      let detail = `Request failed (${res.status})`;
      try {
        const body = (await res.json()) as { detail?: string };
        if (typeof body.detail === 'string' && body.detail.trim()) {
          detail = body.detail.trim();
        }
      } catch {
        // ignore non-json error bodies
      }
      const err = new Error(detail) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }

    return (await res.json()) as T;
  }

  private isRevokedError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const maybe = err as { status?: number; message?: string };
    return maybe.status === 401 || maybe.message === 'session_revoked';
  }

  private errorMessage(err: unknown, fallback: string): string {
    if (err instanceof Error && err.message && err.message !== 'session_revoked') {
      return err.message;
    }
    return fallback;
  }
}
