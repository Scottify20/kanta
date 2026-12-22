import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { LucideVolume2, LucideWandSparkles } from '@lucide/angular';

import { InfoTip } from '../../ui/info-tip/info-tip';
import { SongManifest } from '../../../core/api/songs.service';
import type { MetadataDraft } from './metadata-editor';
import { SongEditorTasksService } from '../../../core/catalog/song-editor-tasks.service';

@Component({
  selector: 'app-replaygain-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, InfoTip, LucideVolume2, LucideWandSparkles],
  templateUrl: './replaygain-panel.html',
  styleUrl: './replaygain-panel.scss',
})
export class ReplaygainPanel {
  readonly song = input.required<SongManifest>();
  readonly values = input.required<MetadataDraft>();
  readonly disabled = input<boolean>(false);
  readonly valueChange = output<{ field: keyof MetadataDraft; value: string }>();
  readonly changed = output<void>();
  readonly busyChange = output<boolean>();

  private readonly tasks = inject(SongEditorTasksService);
  private readonly destroyRef = inject(DestroyRef);

  readonly analyzing = computed(() => this.tasks.isTaskRunning(this.song(), 'replaygain'));
  readonly error = signal('');
  private destroyed = false;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
    });

    effect(() => {
      this.busyChange.emit(this.analyzing());
    });
  }

  set(field: keyof MetadataDraft, value: string): void {
    this.valueChange.emit({ field, value });
  }

  analyze(): void {
    if (this.analyzing() || this.destroyed) return;
    this.error.set('');
    void this.tasks.analyzeReplayGain(this.song()).then(
      () => {
        if (this.destroyed) return;
        this.changed.emit();
      },
      (err: unknown) => {
        if (this.destroyed) return;
        this.error.set(
          err instanceof HttpErrorResponse
            ? err.error?.detail || err.message
            : 'ReplayGain analysis failed.',
        );
      },
    );
  }
}