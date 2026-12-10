import { Injectable } from '@angular/core';

export const LOGS_PATH = '/logs';

@Injectable({ providedIn: 'root' })
export class DevLogsService {
  // Opens the log viewer in its own window: a Tauri window in the desktop app, a browser popup otherwise.
  async openWindow(): Promise<void> {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('open_logs_window');
        return;
      } catch (error) {
        console.error('Could not open Tauri developer logs window:', error);
      }
    }
    window.open(LOGS_PATH, 'kanta-logs', 'popup,width=1000,height=650');
  }
}