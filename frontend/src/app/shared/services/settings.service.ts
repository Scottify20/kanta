import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, firstValueFrom } from 'rxjs';
import { API_URL } from '../../app.config';
import { DEFAULT_ARTIST_DELIMITER_LIST, DEFAULT_GENRE_DELIMITER_LIST } from '../util/metadata-delimiters';

export type DeviceId = 'cuda' | 'mps' | 'directml' | 'vulkan' | 'cpu';

export interface UiDefaults {
  lyrics_color_mode?: 'white' | 'automatic' | 'custom' | 'singer';
  lyrics_custom_colors?: [string, string];
  lyrics_scale?: number;
  mini_lyrics_scale?: number;
  lyrics_display_mode?: 'original' | 'transliteration';
  google_transliteration_enabled?: boolean;
  auto_adjust_key?: boolean;
  round_robin_enabled?: boolean;
}

export interface AppSettings {
  output_dir: string;
  output_dirs: string[];
  default_output_dir: string;
  model_dir: string;
  output_mode: 'basic' | 'full';
  output_quality: 'high' | 'standard' | 'low';
  inference_device: DeviceId;
  keep_original: boolean;
  artist_delimiters: string[];
  genre_delimiters: string[];
  developer_mode?: boolean;
  ui_defaults?: UiDefaults;
  output_dirs_status?: OutputDirectoryStatus[];
  suggested_output_dir?: string;
}

export interface LyricsProviderInfo {
  id: string;
  label: string;
  description: string;
  word_level: boolean;
  enabled: boolean;
  key_required: boolean;
  key_url: string | null;
  key_fields: { id: string; label: string; secret: boolean; value: string }[];
}

export interface LyricsSettings {
  providers: LyricsProviderInfo[];
  auto_fetch: boolean;
}

export interface LyricsTransliterationResponse {
  transliterations: (string | null)[];
}

export interface OutputDirectoryStatus {
  path: string;
  available: boolean;
  writable: boolean;
  free_bytes: number | null;
}

export interface StorageDevice {
  id: string;
  label: string;
  path: string;
  removable: boolean;
  total_bytes: number | null;
  free_bytes: number | null;
  writable: boolean;
  mounted: boolean;
}

export interface InferenceDevice {
  id: DeviceId;
  label: string;
  available: boolean;
}

export interface BrowseFoldersResponse {
  path: string;
  parent: string | null;
  dirs: string[];
}

@Injectable({ providedIn: 'root' })
export class SettingsService {
  private readonly http = inject(HttpClient);
  readonly artistDelimiters = signal(DEFAULT_ARTIST_DELIMITER_LIST);
  readonly genreDelimiters = signal(DEFAULT_GENRE_DELIMITER_LIST);
  private uiDefaultsSeeded = false;

  /** Seeds unset localStorage UI keys from backend/app/default_settings.json without overwriting user choices. */
  applyUiDefaults(defaults?: UiDefaults): void {
    if (!defaults || this.uiDefaultsSeeded || typeof localStorage === 'undefined') return;
    this.uiDefaultsSeeded = true;
    try {
      const seed = (key: string, value: string): void => {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
      };
      if (defaults.lyrics_color_mode && defaults.lyrics_custom_colors?.length === 2) {
        seed(
          'kanta.lyricsColors',
          JSON.stringify({ version: 3, mode: defaults.lyrics_color_mode, custom: defaults.lyrics_custom_colors }),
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
      if (typeof defaults.google_transliteration_enabled === 'boolean') {
        seed('kanta.googleTranslateEnabled', String(defaults.google_transliteration_enabled));
      }
      if (typeof defaults.auto_adjust_key === 'boolean') {
        seed('kanta.party.autoAdjustKey', String(defaults.auto_adjust_key));
      }
      if (typeof defaults.round_robin_enabled === 'boolean') {
        seed('kanta.party.roundRobin', String(defaults.round_robin_enabled));
      }
    } catch {
      // Ignore unavailable storage.
    }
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
    return this.http.post<LyricsTransliterationResponse>(`${API_URL}/api/lyrics/transliterate`, { texts });
  }

  getSettings(): Observable<AppSettings> {
    return this.http.get<AppSettings>(`${API_URL}/api/settings`);
  }

  getDefaults(): Observable<Record<string, unknown>> {
    return this.http.get<Record<string, unknown>>(`${API_URL}/api/settings/defaults`);
  }

  resetSettings(options: { keep_folders?: boolean; keep_keys?: boolean } = {}): Observable<AppSettings> {
    return this.http.post<AppSettings>(`${API_URL}/api/settings/reset`, {
      keep_folders: options.keep_folders ?? true,
      keep_keys: options.keep_keys ?? true,
    });
  }

  updateSettings(settings: Pick<
    AppSettings,
    | 'output_dirs'
    | 'default_output_dir'
    | 'model_dir'
    | 'output_mode'
    | 'output_quality'
    | 'inference_device'
    | 'keep_original'
    | 'artist_delimiters'
    | 'genre_delimiters'
  >): Observable<AppSettings> {
    return this.http.put<AppSettings>(`${API_URL}/api/settings`, settings);
  }

  // Partial update: the backend keeps whatever is not sent.
  patchSettings(settings: Partial<Pick<
    AppSettings,
    'output_dirs' | 'default_output_dir' | 'model_dir' | 'output_mode' | 'output_quality' | 'inference_device' | 'developer_mode' | 'keep_original' | 'artist_delimiters' | 'genre_delimiters'
  >>): Observable<AppSettings> {
    return this.http.put<AppSettings>(`${API_URL}/api/settings`, settings);
  }

  // Native OS folder dialog: Tauri's dialog plugin in the desktop app, the backend host's dialog otherwise.
  // Resolves to undefined when no native dialog is available so callers can fall back.
  async pickFolder(title: string, start = ''): Promise<string | null | undefined> {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        const { open } = await import('@tauri-apps/plugin-dialog');
        const picked = await open({ directory: true, multiple: false, title, defaultPath: start || undefined });
        return typeof picked === 'string' ? picked : null;
      } catch {
        return undefined;
      }
    }
    try {
      const result = await firstValueFrom(this.http.post<{ path: string | null }>(`${API_URL}/api/fs/pick-folder`, { title, start }));
      return result.path;
    } catch {
      return undefined;
    }
  }

  getStorageDevices(): Observable<StorageDevice[]> {
    return this.http.get<StorageDevice[]>(`${API_URL}/api/fs/devices`);
  }

  getDevices(): Observable<InferenceDevice[]> {
    return this.http.get<InferenceDevice[]>(`${API_URL}/api/settings/devices`);
  }

  browseFolders(path = ''): Observable<BrowseFoldersResponse> {
    const params = new HttpParams().set('path', path);
    return this.http.get<BrowseFoldersResponse>(`${API_URL}/api/fs/browse`, { params });
  }
}