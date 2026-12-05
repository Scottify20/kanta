import { CdkDragDrop, DragDropModule, moveItemInArray } from '@angular/cdk/drag-drop';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  LucideExternalLink,
  LucideEye,
  LucideEyeOff,
  LucideGripVertical,
  LucideKeyRound,
  LucideListOrdered,
  LucideX,
} from '@lucide/angular';
import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { ModalShell } from '../../../../shared/components/modal-shell/modal-shell';
import {
  LyricsProviderInfo,
  LyricsSettings,
  SettingsService,
} from '../../../../shared/services/settings.service';

@Component({
  selector: 'app-settings-lyrics',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DragDropModule,
    InfoTip,
    ModalShell,
    LucideExternalLink,
    LucideEye,
    LucideEyeOff,
    LucideGripVertical,
    LucideKeyRound,
    LucideListOrdered,
    LucideX,
  ],
  templateUrl: './settings-lyrics.html',
  styleUrl: './settings-lyrics.scss',
})
export class SettingsLyrics {
  private readonly settings = inject(SettingsService);
  private readonly destroyRef = inject(DestroyRef);

  readonly providers = signal<LyricsProviderInfo[]>([]);
  readonly autoFetch = signal(false);
  readonly error = signal('');
  readonly open = signal(false);
  readonly expanded = signal<string | null>(null);
  readonly revealedKeys = signal<Record<string, boolean>>({});

  readonly enabledCount = computed(
    () => this.providers().filter((provider) => provider.enabled).length,
  );
  readonly wordLevelEnabledCount = computed(
    () => this.providers().filter((provider) => provider.enabled && provider.word_level).length,
  );

  constructor() {
    this.reload();
  }

  reload(): void {
    this.settings
      .getLyricsSettings()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (value) => this.apply(value),
        error: () => this.error.set('Could not load lyrics providers.'),
      });
  }

  closeModal(): void {
    this.open.set(false);
    this.revealedKeys.set({});
  }

  setProvider(provider: LyricsProviderInfo, enabled: boolean): void {
    this.providers.update((list) =>
      list.map((entry) => (entry.id === provider.id ? { ...entry, enabled } : entry)),
    );
    this.save({ providers: { [provider.id]: enabled } });
  }

  setAutoFetch(enabled: boolean): void {
    this.autoFetch.set(enabled);
    this.save({ auto_fetch: enabled });
  }

  drop(event: CdkDragDrop<LyricsProviderInfo[]>): void {
    if (event.previousIndex === event.currentIndex) return;
    const list = [...this.providers()];
    moveItemInArray(list, event.previousIndex, event.currentIndex);
    this.providers.set(list);
    this.save({ order: list.map((provider) => provider.id) });
  }

  toggleKeys(id: string): void {
    this.expanded.update((current) => (current === id ? null : id));
  }

  isFieldRevealed(providerId: string, fieldId: string): boolean {
    return this.revealedKeys()[`${providerId}:${fieldId}`] === true;
  }

  toggleFieldReveal(providerId: string, fieldId: string): void {
    const key = `${providerId}:${fieldId}`;
    this.revealedKeys.update((state) => ({ ...state, [key]: !state[key] }));
  }

  hasKeys(provider: LyricsProviderInfo): boolean {
    return provider.key_fields
      .filter((field) => field.id !== 'storefront')
      .every((field) => !!field.value.trim());
  }

  setKey(provider: LyricsProviderInfo, fieldId: string, value: string): void {
    const fields = provider.key_fields.map((field) =>
      field.id === fieldId ? { ...field, value } : field,
    );
    this.providers.update((list) =>
      list.map((entry) => (entry.id === provider.id ? { ...entry, key_fields: fields } : entry)),
    );
    this.save({
      keys: {
        [provider.id]: Object.fromEntries(fields.map((field) => [field.id, field.value])),
      },
    });
  }

  private save(update: Parameters<SettingsService['updateLyricsSettings']>[0]): void {
    this.settings.updateLyricsSettings(update).subscribe({
      next: (value) => {
        this.error.set('');
        this.apply(value);
      },
      error: () => {
        this.error.set('Could not save lyrics provider settings.');
        this.settings.getLyricsSettings().subscribe((value) => this.apply(value));
      },
    });
  }

  private apply(value: LyricsSettings): void {
    this.providers.set(value.providers);
    this.autoFetch.set(value.auto_fetch);
  }
}