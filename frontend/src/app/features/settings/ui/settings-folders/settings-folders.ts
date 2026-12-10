import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { LucideCircleAlert, LucideFolderOpen, LucidePlus, LucideTrash2 } from '@lucide/angular';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { OutputDirectoryStatus } from '../../../../core/api/settings.service';

@Component({
  selector: 'app-settings-folders',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, LucideCircleAlert, LucideFolderOpen, LucidePlus, LucideTrash2, Tooltip],
  templateUrl: './settings-folders.html',
  styleUrl: './settings-folders.scss',
})
export class SettingsFolders {
  readonly outputDirs = input.required<string[]>();
  readonly defaultOutputDir = input.required<string>();
  readonly newOutputDir = input.required<string>();
  readonly statuses = input<OutputDirectoryStatus[]>([]);
  readonly placeholder = input('Path to a folder');

  readonly outputDirsChange = output<string[]>();
  readonly defaultOutputDirChange = output<string>();
  readonly newOutputDirChange = output<string>();
  readonly browseRequest = output<'output' | 'model'>();

  statusFor(path: string): OutputDirectoryStatus | undefined {
    return this.statuses().find((item) => item.path === path);
  }

  formatFreeBytes(bytes: number | null | undefined): string {
    if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${value.toFixed(unit ? 1 : 0)} ${units[unit]} free`;
  }

  addOutputDir(): void {
    const path = this.newOutputDir().trim();
    if (!path || this.outputDirs().includes(path)) return;
    this.outputDirsChange.emit([...this.outputDirs(), path]);
    if (!this.defaultOutputDir()) this.defaultOutputDirChange.emit(path);
    this.newOutputDirChange.emit('');
  }

  removeOutputDir(path: string): void {
    if (this.outputDirs().length <= 1) return;
    const remaining = this.outputDirs().filter((directory) => directory !== path);
    this.outputDirsChange.emit(remaining);
    if (this.defaultOutputDir() === path) this.defaultOutputDirChange.emit(remaining[0]);
  }
}