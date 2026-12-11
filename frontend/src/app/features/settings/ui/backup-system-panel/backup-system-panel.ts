import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { SetupService } from '../../../../core/api/setup.service';
import {
  LucideCheck,
  LucideCircleAlert,
  LucideDownload,
  LucideRotateCcw,
  LucideTerminal,
  LucideUpload,
  LucideX,
  LucideSparkles
} from '@lucide/angular';
import { InfoTip } from '../../../../shared/ui/info-tip/info-tip';
import { ModalShell } from '../../../../shared/ui/modal-shell/modal-shell';
import {
  AppSettings,
  BackupCategory,
  BackupImportResult,
  BackupInspectResult,
  SettingsService,
} from '../../../../core/api/settings.service';
import { ToastService } from '../../../../core/shell/toast.service';

interface CategoryDescriptor {
  id: BackupCategory;
  label: string;
  tip: string;
  sensitive?: boolean;
  machineSpecific?: boolean;
}

const BACKUP_CATEGORIES: readonly CategoryDescriptor[] = [
  {
    id: 'playback_and_ui',
    label: 'Playback & Display',
    tip: 'ReplayGain, output boost, announcements, Up Next timing, lyrics colors, and transliteration.',
  },
  {
    id: 'singer_profiles',
    label: 'Singer Profiles',
    tip: 'Saved household singers, avatars, accent colors, and calibrated vocal ranges.',
  },
  {
    id: 'processing_and_library',
    label: 'Processing & Providers',
    tip: 'Separation mode, audio format, vocal model, tag separators, and lyrics provider priority.',
  },
  {
    id: 'playlists',
    label: 'Playlists',
    tip: 'Saved playlists and song lists.',
  },
  {
    id: 'machine_paths',
    label: 'Folder Paths & GPU',
    tip: 'Output folders, models directory, and inference accelerator (specific to this PC).',
    machineSpecific: true,
  },
  {
    id: 'api_keys',
    label: 'API Keys',
    tip: 'Lyrics provider credentials and Google Translate key. Keep this backup file private.',
    sensitive: true,
  },
];

@Component({
  selector: 'app-backup-system-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    InfoTip,
    ModalShell,
    LucideCheck,
    LucideCircleAlert,
    LucideDownload,
    LucideRotateCcw,
    LucideTerminal,
    LucideUpload,
    LucideX,
    LucideSparkles
  ],
  templateUrl: './backup-system-panel.html',
  styleUrl: './backup-system-panel.scss',
})
export class BackupSystemPanel {
  readonly developerMode = input.required<boolean>();
  readonly developerModeChange = output<boolean>();
  readonly backupImported = output<BackupImportResult>();
  readonly settingsReset = output<AppSettings>();

  private readonly settingsService = inject(SettingsService);
  private readonly toast = inject(ToastService);

  protected readonly setup = inject(SetupService);

  readonly categories = BACKUP_CATEGORIES;

  readonly exportSelected = signal<Set<BackupCategory>>(
    new Set(['playback_and_ui', 'singer_profiles', 'processing_and_library', 'playlists']),
  );
  readonly exporting = signal(false);

  readonly importPayload = signal<unknown | null>(null);
  readonly importFileName = signal('');
  readonly importInspect = signal<BackupInspectResult | null>(null);
  readonly importSelected = signal<Set<BackupCategory>>(new Set());
  readonly mergeProfiles = signal(true);
  readonly mergePlaylists = signal(true);
  readonly inspecting = signal(false);
  readonly importing = signal(false);
  readonly importError = signal('');

  readonly resetModalOpen = signal(false);
  readonly resetKeepFolders = signal(true);
  readonly resetKeepKeys = signal(true);
  readonly resetKeepProfiles = signal(true);
  readonly resetting = signal(false);

  readonly canExport = computed(() => !this.exporting() && this.exportSelected().size > 0);
  readonly canImport = computed(
    () => !this.importing() && !!this.importInspect()?.valid && this.importSelected().size > 0,
  );

  readonly availableImportCategories = computed(() => {
    const inspected = this.importInspect();
    if (!inspected) return [];
    return this.categories
      .filter((cat) => inspected.categories[cat.id]?.present)
      .map((cat) => ({
        ...cat,
        count: inspected.categories[cat.id]?.count ?? 0,
      }));
  });

  toggleExportCategory(id: BackupCategory): void {
    this.exportSelected.update((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  toggleImportCategory(id: BackupCategory): void {
    this.importSelected.update((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async exportBackup(): Promise<void> {
    if (!this.canExport()) return;
    this.exporting.set(true);
    try {
      const selected = [...this.exportSelected()];
      const envelope = await firstValueFrom(
        this.settingsService.exportBackup({ categories: selected }),
      );
      const stamp = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `kanta-backup-${stamp}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.toast.success(`Backup exported (${selected.length} categories).`, undefined, {
        category: 'error',
      });
    } catch (error) {
      this.toast.error(this.errorMessage(error, 'Could not export backup.'));
    } finally {
      this.exporting.set(false);
    }
  }

  async onImportFileSelected(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file) return;
    await this.inspectFile(file);
  }

  async onImportDrop(event: DragEvent): Promise<void> {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (file) await this.inspectFile(file);
  }

  clearImport(): void {
    this.importPayload.set(null);
    this.importFileName.set('');
    this.importInspect.set(null);
    this.importSelected.set(new Set());
    this.importError.set('');
  }

  async confirmImport(): Promise<void> {
    if (!this.canImport()) return;
    this.importing.set(true);
    this.importError.set('');
    try {
      const result = await firstValueFrom(
        this.settingsService.importBackup({
          backup: this.importPayload(),
          categories: [...this.importSelected()],
          merge_profiles: this.mergeProfiles(),
          merge_playlists: this.mergePlaylists(),
        }),
      );
      this.backupImported.emit(result);
      this.clearImport();
      this.toast.success('Backup restored.', undefined, { category: 'error' });
    } catch (error) {
      this.importError.set(this.errorMessage(error, 'Could not restore backup.'));
    } finally {
      this.importing.set(false);
    }
  }

  async confirmReset(): Promise<void> {
    if (this.resetting()) return;
    this.resetting.set(true);
    try {
      const settings = await firstValueFrom(
        this.settingsService.resetSettings({
          keep_folders: this.resetKeepFolders(),
          keep_keys: this.resetKeepKeys(),
          keep_profiles: this.resetKeepProfiles(),
        }),
      );
      this.resetModalOpen.set(false);
      this.settingsReset.emit(settings);
      this.toast.success('Settings reset to defaults.', undefined, { category: 'error' });
    } catch (error) {
      this.toast.error(this.errorMessage(error, 'Could not reset settings.'));
    } finally {
      this.resetting.set(false);
    }
  }

  formatExportDate(iso?: string): string {
    if (!iso) return 'Unknown date';
    const dt = new Date(iso);
    return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleDateString();
  }

  private async inspectFile(file: File): Promise<void> {
    this.importError.set('');
    this.inspecting.set(true);
    try {
      if (file.size > 20 * 1024 * 1024) {
        throw new Error('Backup file exceeds 20 MB.');
      }
      const rawText = await file.text();
      const parsed: unknown = JSON.parse(rawText);
      const inspected = await firstValueFrom(this.settingsService.inspectBackup(parsed));

      this.importPayload.set(parsed);
      this.importFileName.set(file.name);
      this.importInspect.set(inspected);

      const autoSelect = new Set<BackupCategory>();
      for (const cat of this.categories) {
        if (inspected.categories[cat.id]?.present && !cat.machineSpecific) {
          autoSelect.add(cat.id);
        }
      }
      this.importSelected.set(autoSelect);
    } catch (error) {
      this.clearImport();
      this.importError.set(
        error instanceof SyntaxError
          ? 'Selected file is not valid JSON.'
          : this.errorMessage(error, 'Could not read backup file.'),
      );
    } finally {
      this.inspecting.set(false);
    }
  }

  private errorMessage(error: unknown, fallback: string): string {
    if (error instanceof HttpErrorResponse) {
      return error.error?.detail || error.message || fallback;
    }
    return error instanceof Error ? error.message : fallback;
  }
}