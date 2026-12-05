import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { LucideArrowUp, LucideCheck, LucideFolder, LucideX } from '@lucide/angular';
import { Subscription } from 'rxjs';
import { ModalShell } from '../../../../shared/components/modal-shell/modal-shell';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { BrowseFoldersResponse, SettingsService } from '../../../../shared/services/settings.service';

@Component({
  selector: 'app-settings-folder-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModalShell, Tooltip, LucideArrowUp, LucideCheck, LucideFolder, LucideX],
  templateUrl: './settings-folder-picker.html',
  styleUrl: './settings-folder-picker.scss',
})
export class SettingsFolderPicker {
  readonly open = input(true);
  readonly initialPath = input('');
  readonly title = input('Choose a folder');
  readonly selected = output<string>();
  readonly cancelled = output<void>();

  readonly current = signal<BrowseFoldersResponse | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');

  private readonly settings = inject(SettingsService);
  private readonly destroyRef = inject(DestroyRef);
  private activeRequest: Subscription | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => this.activeRequest?.unsubscribe());

    effect(() => {
      if (this.open()) {
        this.load(this.initialPath());
      } else {
        this.activeRequest?.unsubscribe();
        this.activeRequest = null;
      }
    });
  }

  load(path: string): void {
    this.activeRequest?.unsubscribe();
    this.loading.set(true);
    this.error.set('');
    this.activeRequest = this.settings.browseFolders(path).subscribe({
      next: (result) => {
        this.current.set(result);
        this.loading.set(false);
      },
      error: () => {
        this.error.set('Could not browse this folder.');
        this.loading.set(false);
      },
    });
  }

  openDirectory(name: string): void {
    const path = this.current()?.path ?? '';
    if (!path && /^[A-Za-z]:[\\/]?$/.test(name)) {
      this.load(name);
      return;
    }
    const separator = /[\\]/.test(path) || /^[A-Za-z]:/.test(path) ? '\\' : '/';
    this.load(`${path.replace(/[\\/]+$/, '')}${separator}${name}`);
  }

  goUp(): void {
    const parent = this.current()?.parent;
    if (parent !== null && parent !== undefined) {
      this.load(parent);
    }
  }

  confirmSelection(): void {
    const path = this.current()?.path;
    if (path) this.selected.emit(path);
  }
}