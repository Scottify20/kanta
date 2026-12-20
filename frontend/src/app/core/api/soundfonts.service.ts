import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, firstValueFrom } from 'rxjs';

import { API_URL } from './api-config';
import type { ModelTaskStatus } from './settings.models';

export interface SoundFontInfo {
  id: string;
  label: string;
  description: string;
  approx_mb: number;
  recommended: boolean;
  installed: boolean;
  size_bytes: number;
  custom: boolean;
  url: string | null;
}

export interface SoundFontsInventoryResponse {
  soundfonts_dir: string;
  default_soundfont: string | null;
  installed_count: number;
  total_bytes: number;
  soundfonts: SoundFontInfo[];
}

const ACTIVE_SF_KEY = 'kanta.soundfont.active';

@Injectable({ providedIn: 'root' })
export class SoundFontsService {
  private readonly http = inject(HttpClient);

  readonly inventory = signal<SoundFontsInventoryResponse | null>(null);
  readonly activeSoundFontId = signal<string | null>(this.readStoredId());
  readonly loadingBuffer = signal(false);

  private readonly bufferCache = new Map<string, ArrayBuffer>();
  private inFlightReady: Promise<{ id: string; buffer: ArrayBuffer }> | null = null;

  getInventory(): Observable<SoundFontsInventoryResponse> {
    return this.http.get<SoundFontsInventoryResponse>(`${API_URL}/api/soundfonts`);
  }

  async refreshInventory(): Promise<SoundFontsInventoryResponse> {
    const inv = await firstValueFrom(this.getInventory());
    this.inventory.set(inv);
    const current = this.activeSoundFontId();
    const stillInstalled = current && inv.soundfonts.some((s) => s.id === current && s.installed);
    if (!stillInstalled && inv.default_soundfont) {
      this.setActiveSoundFont(inv.default_soundfont);
    }
    return inv;
  }

  setActiveSoundFont(id: string | null): void {
    this.activeSoundFontId.set(id);
    try {
      if (id) globalThis.localStorage?.setItem(ACTIVE_SF_KEY, id);
      else globalThis.localStorage?.removeItem(ACTIVE_SF_KEY);
    } catch {
      // storage unavailable
    }
  }

  downloadSoundFont(
    sfId: string,
  ): Observable<{ status: string; task_id?: string; soundfont_id: string }> {
    return this.http.post<{ status: string; task_id?: string; soundfont_id: string }>(
      `${API_URL}/api/soundfonts/${encodeURIComponent(sfId)}/download`,
      {},
    );
  }

  getDownloadStatus(taskId: string): Observable<ModelTaskStatus> {
    return this.http.get<ModelTaskStatus>(`${API_URL}/api/status/${encodeURIComponent(taskId)}`);
  }

  uploadSoundFont(file: File): Observable<{ installed: string; size_bytes: number; url: string }> {
    const body = new FormData();
    body.append('file', file);
    return this.http.post<{ installed: string; size_bytes: number; url: string }>(
      `${API_URL}/api/soundfonts/upload`,
      body,
    );
  }

  deleteSoundFont(id: string): Observable<{ deleted: string; freed_bytes: number }> {
    this.bufferCache.delete(id);
    return this.http.delete<{ deleted: string; freed_bytes: number }>(
      `${API_URL}/api/soundfonts/${encodeURIComponent(id)}`,
    );
  }

  /**
   * Ensures an installed SoundFont is available (auto-downloading the recommended bank on first use)
   * and returns its cached ArrayBuffer for SpessaSynth.
   */
  async ensureActiveSoundFontBuffer(): Promise<{ id: string; buffer: ArrayBuffer }> {
    const activeId = this.activeSoundFontId();
    const cached = activeId ? this.bufferCache.get(activeId) : undefined;
    if (activeId && cached) {
      return { id: activeId, buffer: cached };
    }
    if (this.inFlightReady) return this.inFlightReady;

    const task = this.resolveAndFetchBuffer().finally(() => {
      this.inFlightReady = null;
      this.loadingBuffer.set(false);
    });
    this.inFlightReady = task;
    return task;
  }

  private async resolveAndFetchBuffer(): Promise<{ id: string; buffer: ArrayBuffer }> {
    this.loadingBuffer.set(true);
    let inv = await this.refreshInventory();

    let selectedId = this.activeSoundFontId();
    let entry = inv.soundfonts.find((sf) => sf.id === selectedId && sf.installed) ?? null;
    if (!entry && inv.default_soundfont) {
      entry = inv.soundfonts.find((sf) => sf.id === inv.default_soundfont && sf.installed) ?? null;
    }

    if (!entry) {
      const target = inv.soundfonts.find((sf) => sf.recommended) ?? inv.soundfonts[0];
      if (!target) {
        throw new Error('No SoundFont available. Install a .sf2 or .sf3 bank in Settings.');
      }
      const dl = await firstValueFrom(this.downloadSoundFont(target.id));
      if (dl.status !== 'already_installed' && dl.task_id) {
        await this.waitForDownload(dl.task_id);
      }
      inv = await this.refreshInventory();
      entry = inv.soundfonts.find((sf) => sf.id === target.id && sf.installed) ?? null;
    }

    if (!entry || !entry.url) {
      throw new Error('SoundFont download did not complete. Check your connection and try again.');
    }

    this.setActiveSoundFont(entry.id);
    const cached = this.bufferCache.get(entry.id);
    if (cached) {
      return { id: entry.id, buffer: cached };
    }

    const fullUrl = entry.url.startsWith('http') ? entry.url : `${API_URL}${entry.url}`;
    const response = await fetch(fullUrl);
    if (!response.ok) {
      throw new Error(`Could not load SoundFont (${response.status}).`);
    }
    const buffer = await response.arrayBuffer();
    this.bufferCache.set(entry.id, buffer);
    return { id: entry.id, buffer };
  }

  private async waitForDownload(taskId: string): Promise<void> {
    for (let attempt = 0; attempt < 240; attempt++) {
      const status = await firstValueFrom(this.getDownloadStatus(taskId));
      if (status.status === 'completed') return;
      if (status.status === 'failed' || status.status === 'cancelled') {
        throw new Error(status.error || 'SoundFont download failed.');
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error('SoundFont download timed out.');
  }

  private readStoredId(): string | null {
    try {
      return globalThis.localStorage?.getItem(ACTIVE_SF_KEY) ?? null;
    } catch {
      return null;
    }
  }
}