import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, finalize, firstValueFrom, shareReplay, tap } from 'rxjs';
import { API_URL } from './api-config';
import type { UserProfile } from '../party/party-session.models';
import {
  DEFAULT_ARTIST_DELIMITER_LIST,
  DEFAULT_GENRE_DELIMITER_LIST,
  setCustomProtectedMetadataNames,
} from '../../shared/util/metadata-delimiters';
import type {
  AppSettings,
  BackupCategory,
  BackupEnvelope,
  BackupImportResult,
  BackupInspectResult,
  BootstrapSettings,
  BrowseFoldersResponse,
  DeviceId,
  InferenceDevice,
  LyricsSettings,
  LyricsTransliterationResponse,
  ModelTaskStatus,
  ModelsInventoryResponse,
  SeparationQuality,
  SeparationQualityOption,
  SettingsPatchPayload,
  StorageDevice,
  UiDefaults,
  VocalModelInfo,
} from './settings.models';

export * from './settings.models';

export interface FilePickerFilter {
  name: string;
  extensions: string[];
}

const MIDI_ARCHIVE_PICKER_FILTERS: FilePickerFilter[] = [
  {
    name: 'Archives & MIDI/KAR',
    extensions: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'tbz2', 'xz', 'txz', 'mid', 'midi', 'kar', 'rmi'],
  },
  {
    name: 'Archives (.zip, .rar, .7z, .tar)',
    extensions: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'tbz2', 'xz', 'txz'],
  },
  {
    name: 'MIDI / KAR files',
    extensions: ['mid', 'midi', 'kar', 'rmi'],
  },
];

@Injectable({ providedIn: 'root' })
export class SettingsService {
  private readonly http = inject(HttpClient);
  readonly artistDelimiters = signal(DEFAULT_ARTIST_DELIMITER_LIST);
  readonly genreDelimiters = signal(DEFAULT_GENRE_DELIMITER_LIST);
  readonly protectedNames = signal<string[]>([]);
  /** Reactive Developer Mode state (always defaults to false until loaded from backend). */
  readonly developerMode = signal(false);
  readonly uiSettings = signal<UiDefaults | null>(null);
  private uiDefaultsSeeded = false;
  private inflightBootstrap$: Observable<BootstrapSettings> | null = null;
  private inflightSettings$: Observable<AppSettings> | null = null;

  setProtectedNamesLocal(names: readonly string[]): void {
    const cleaned = [...names];
    setCustomProtectedMetadataNames(cleaned);
    this.protectedNames.set(cleaned);
  }

  /** Seeds unset localStorage UI keys from backend defaults without overwriting user choices. */
  applyUiDefaults(defaults?: UiDefaults & { reduced_glass?: boolean }): void {
    if (!defaults || this.uiDefaultsSeeded || typeof localStorage === 'undefined') return;
    this.uiDefaultsSeeded = true;
    try {
      const seed = (key: string, value: string): void => {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
      };
      if (typeof defaults.ui_scale === 'number') {
        seed('kanta.uiScale', String(defaults.ui_scale));
      }
      if (typeof defaults.reduced_glass === 'boolean') {
        seed('kanta.reducedGlass', String(defaults.reduced_glass));
      }
      if (defaults.lyrics_color_mode && defaults.lyrics_custom_colors?.length === 2) {
        seed(
          'kanta.lyricsColors',
          JSON.stringify({
            version: 3,
            mode: defaults.lyrics_color_mode,
            custom: defaults.lyrics_custom_colors,
          }),
        );
      }
      if (typeof defaults.lyrics_scale === 'number') {
        seed('kanta.lyricsScale', String(defaults.lyrics_scale));
      }
      if (typeof defaults.mini_lyrics_scale === 'number') {
        seed('kanta.miniLyrics.scale', String(defaults.mini_lyrics_scale));
      }
      if (defaults.lyrics_display_mode) {
        seed('kanta.lyricsDisplayMode', defaults.lyrics_display_mode);
      }
      if (defaults.pitch_guide_mode) {
        seed('kanta.pitchGuideMode', defaults.pitch_guide_mode);
      }
      if (typeof defaults.google_transliteration_enabled === 'boolean') {
        seed('kanta.googleTranslateEnabled', String(defaults.google_transliteration_enabled));
      }
      if (typeof defaults.auto_adjust_key === 'boolean') {
        seed('kanta.party.autoAdjustKey', String(defaults.auto_adjust_key));
      }
      if (typeof defaults.round_robin_enabled === 'boolean') {
        seed('kanta.party.roundRobin', String(defaults.round_robin_enabled));
      }
      if (typeof defaults.replaygain_enabled === 'boolean') {
        seed('kanta.replayGain.enabled', String(defaults.replaygain_enabled));
      }
      if (defaults.replaygain_mode) {
        seed('kanta.replayGain.mode', defaults.replaygain_mode);
      }
      if (typeof defaults.volume_boost_db === 'number') {
        seed('kanta.volumeBoostDb', String(defaults.volume_boost_db));
      }
      if (typeof defaults.midi_gain_trim_db === 'number') {
        seed('kanta.midi.gainTrimDb', String(defaults.midi_gain_trim_db));
      }
      if (typeof defaults.midi_reverb_gain === 'number') {
        seed('kanta.midi.reverbGain', String(defaults.midi_reverb_gain));
      }
      if (typeof defaults.midi_chorus_gain === 'number') {
        seed('kanta.midi.chorusGain', String(defaults.midi_chorus_gain));
      }
    } catch {
      // Ignore unavailable storage.
    }
  }

  private syncLocalSignals(settings: Partial<AppSettings>): void {
    if (settings.artist_delimiters?.length) {
      this.artistDelimiters.set(settings.artist_delimiters);
    }
    if (settings.genre_delimiters?.length) {
      this.genreDelimiters.set(settings.genre_delimiters);
    }
    if (Array.isArray(settings.protected_names)) {
      this.setProtectedNamesLocal(settings.protected_names);
    }
    this.developerMode.set(settings.developer_mode === true);
    if (settings.ui) {
      this.uiSettings.set(settings.ui);
    }
    this.applyUiDefaults(settings.ui ?? settings.ui_defaults);
  }

  getLyricsSettings(): Observable<LyricsSettings> {
    return this.http.get<LyricsSettings>(`${API_URL}/api/settings/lyrics`);
  }

  updateLyricsSettings(update: {
    providers?: Record<string, boolean>;
    auto_fetch?: boolean;
    order?: string[];
    keys?: Record<string, Record<string, string>>;
  }): Observable<LyricsSettings> {
    return this.http.put<LyricsSettings>(`${API_URL}/api/settings/lyrics`, update);
  }

  transliterateLyrics(texts: string[]): Observable<LyricsTransliterationResponse> {
    return this.http.post<LyricsTransliterationResponse>(`${API_URL}/api/lyrics/transliterate`, {
      texts,
    });
  }

  getGoogleTranslateSettings(): Observable<{ api_key_configured: boolean }> {
    return this.http.get<{ api_key_configured: boolean }>(`${API_URL}/api/settings/google-translate`);
  }

  updateGoogleTranslateApiKey(apiKey: string | null): Observable<{ api_key_configured: boolean }> {
    return this.http.put<{ api_key_configured: boolean }>(`${API_URL}/api/settings/google-translate`, {
      api_key: apiKey,
    });
  }

  getBootstrapSettings(): Observable<BootstrapSettings> {
    if (!this.inflightBootstrap$) {
      this.inflightBootstrap$ = this.http
        .get<BootstrapSettings>(`${API_URL}/api/settings/bootstrap`)
        .pipe(
          tap((settings) => this.syncLocalSignals(settings)),
          shareReplay({ bufferSize: 1, refCount: false }),
          finalize(() => {
            this.inflightBootstrap$ = null;
          }),
        );
    }
    return this.inflightBootstrap$;
  }

  getSettings(): Observable<AppSettings> {
    if (!this.inflightSettings$) {
      this.inflightSettings$ = this.http
        .get<AppSettings>(`${API_URL}/api/settings`)
        .pipe(
          tap((settings) => this.syncLocalSignals(settings)),
          shareReplay({ bufferSize: 1, refCount: false }),
          finalize(() => {
            this.inflightSettings$ = null;
          }),
        );
    }
    return this.inflightSettings$;
  }

  getDefaults(): Observable<Record<string, unknown>> {
    return this.http.get<Record<string, unknown>>(`${API_URL}/api/settings/defaults`);
  }

  getVocalModels(device?: DeviceId, quality?: SeparationQuality): Observable<VocalModelInfo[]> {
    let params = new HttpParams();
    if (device) params = params.set('device', device);
    if (quality) params = params.set('quality', quality);
    return this.http.get<VocalModelInfo[]>(`${API_URL}/api/settings/models`, { params });
  }

  getSeparationQualities(device?: DeviceId): Observable<SeparationQualityOption[]> {
    const params = device ? new HttpParams().set('device', device) : undefined;
    return this.http.get<SeparationQualityOption[]>(`${API_URL}/api/settings/qualities`, { params });
  }

  getModelsInventory(): Observable<ModelsInventoryResponse> {
    return this.http.get<ModelsInventoryResponse>(`${API_URL}/api/models`);
  }

  deleteModel(
    modelId: string,
  ): Observable<{ deleted: string; freed_bytes: number; removed_files: string[] }> {
    return this.http.delete<{ deleted: string; freed_bytes: number; removed_files: string[] }>(
      `${API_URL}/api/models/${encodeURIComponent(modelId)}`,
    );
  }

  downloadModel(modelId: string): Observable<{ status: string; task_id?: string; model_id: string }> {
    return this.http.post<{ status: string; task_id?: string; model_id: string }>(
      `${API_URL}/api/models/${encodeURIComponent(modelId)}/download`,
      {},
    );
  }

  getModelTaskStatus(taskId: string): Observable<ModelTaskStatus> {
    return this.http.get<ModelTaskStatus>(`${API_URL}/api/status/${encodeURIComponent(taskId)}`);
  }

  getUiSettings(): Observable<UiDefaults> {
    return this.http
      .get<UiDefaults>(`${API_URL}/api/settings/ui`)
      .pipe(tap((ui) => this.uiSettings.set(ui)));
  }

  patchUiSettings(patch: UiDefaults): Observable<UiDefaults> {
    return this.http
      .patch<UiDefaults>(`${API_URL}/api/settings/ui`, patch)
      .pipe(tap((ui) => this.uiSettings.set(ui)));
  }

  resetSettings(
    options: { keep_folders?: boolean; keep_keys?: boolean; keep_profiles?: boolean } = {},
  ): Observable<AppSettings> {
    return this.http
      .post<AppSettings>(`${API_URL}/api/settings/reset`, {
        keep_folders: options.keep_folders ?? true,
        keep_keys: options.keep_keys ?? true,
        keep_profiles: options.keep_profiles ?? true,
      })
      .pipe(tap((settings) => this.syncLocalSignals(settings)));
  }

  exportBackup(options: {
    categories?: BackupCategory[];
    include_paths?: boolean;
    include_keys?: boolean;
  }): Observable<BackupEnvelope> {
    return this.http.post<BackupEnvelope>(`${API_URL}/api/settings/backup/export`, options);
  }

  inspectBackup(payload: unknown): Observable<BackupInspectResult> {
    return this.http.post<BackupInspectResult>(`${API_URL}/api/settings/backup/inspect`, payload);
  }

  importBackup(options: {
    backup: unknown;
    categories?: BackupCategory[];
    merge_profiles?: boolean;
    merge_playlists?: boolean;
  }): Observable<BackupImportResult> {
    return this.http
      .post<BackupImportResult>(`${API_URL}/api/settings/backup/import`, options)
      .pipe(tap((res) => this.syncLocalSignals(res.settings)));
  }

  updateSettings(settings: SettingsPatchPayload): Observable<AppSettings> {
    return this.http
      .put<AppSettings>(`${API_URL}/api/settings`, settings)
      .pipe(tap((updated) => this.syncLocalSignals(updated)));
  }

  patchSettings(settings: SettingsPatchPayload): Observable<AppSettings> {
    return this.updateSettings(settings);
  }

  getProfiles(): Observable<UserProfile[]> {
    return this.http.get<UserProfile[]>(`${API_URL}/api/profiles`);
  }

  saveProfile(profile: UserProfile): Observable<UserProfile> {
    return this.http.put<UserProfile>(
      `${API_URL}/api/profiles/${encodeURIComponent(profile.id)}`,
      profile,
    );
  }

  deleteProfile(profileId: string): Observable<{ deleted: boolean; id: string }> {
    return this.http.delete<{ deleted: boolean; id: string }>(
      `${API_URL}/api/profiles/${encodeURIComponent(profileId)}`,
    );
  }

  syncProfiles(profiles: UserProfile[], replace = false): Observable<UserProfile[]> {
    return this.http.post<UserProfile[]>(`${API_URL}/api/profiles/sync`, { profiles, replace });
  }

  async pickFolder(title: string, start = ''): Promise<string | null | undefined> {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        const { open } = await import('@tauri-apps/plugin-dialog');
        const picked = await open({
          directory: true,
          multiple: false,
          title,
          defaultPath: start || undefined,
        });
        return typeof picked === 'string' ? picked : null;
      } catch {
        return undefined;
      }
    }
    try {
      const result = await firstValueFrom(
        this.http.post<{ path: string | null }>(`${API_URL}/api/fs/pick-folder`, { title, start }),
      );
      return result.path;
    } catch {
      return undefined;
    }
  }

  async pickFile(
    title: string,
    start = '',
    filters?: FilePickerFilter[],
  ): Promise<string | null | undefined> {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        const { open } = await import('@tauri-apps/plugin-dialog');
        const picked = await open({
          directory: false,
          multiple: false,
          title,
          defaultPath: start || undefined,
          filters,
        });
        return typeof picked === 'string' ? picked : null;
      } catch {
        return undefined;
      }
    }
    try {
      const result = await firstValueFrom(
        this.http.post<{ path: string | null }>(`${API_URL}/api/fs/pick-file`, {
          title,
          start,
          filters,
        }),
      );
      return result.path;
    } catch {
      return undefined;
    }
  }

  pickArchiveFile(title: string, start = ''): Promise<string | null | undefined> {
    return this.pickFile(title, start, MIDI_ARCHIVE_PICKER_FILTERS);
  }

  async openFolder(path: string): Promise<void> {
    await firstValueFrom(
      this.http.post<{ opened: boolean; path: string }>(`${API_URL}/api/fs/open-folder`, { path }),
    );
  }

  getStorageDevices(): Observable<StorageDevice[]> {
    return this.http.get<StorageDevice[]>(`${API_URL}/api/fs/devices`);
  }

  getDevices(): Observable<InferenceDevice[]> {
    return this.http.get<InferenceDevice[]>(`${API_URL}/api/settings/devices`);
  }

  browseFolders(path = ''): Observable<BrowseFoldersResponse> {
    const params = path ? new HttpParams().set('path', path) : undefined;
    return this.http.get<BrowseFoldersResponse>(`${API_URL}/api/fs/browse`, { params });
  }
}