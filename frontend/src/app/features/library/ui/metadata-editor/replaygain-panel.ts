import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { LucideVolume2, LucideWandSparkles } from '@lucide/angular';

import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { SongManifest, SongsService } from '../../../../shared/services/songs.service';
import { ToastService } from '../../../../shared/services/toast.service';
import type { MetadataDraft } from './metadata-editor';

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
  readonly valueChange = output<{ field: keyof MetadataDraft; value: string }>();
  readonly changed = output<void>();

  readonly analyzing = signal(false);
  readonly error = signal('');

  private readonly service = inject(SongsService);
  private readonly toast = inject(ToastService);

  set(field: keyof MetadataDraft, value: string): void {
    this.valueChange.emit({ field, value });
  }

  analyze(): void {
    if (this.analyzing()) return;
    this.analyzing.set(true);
    this.error.set('');
    this.service.analyzeSongReplayGain(this.song()).subscribe({
      next: (result) => {
        this.set(
          'replaygain_track_gain',
          result.replaygain_track_gain == null ? '' : String(result.replaygain_track_gain),
        );
        this.set(
          'replaygain_track_peak',
          result.replaygain_track_peak == null ? '' : String(result.replaygain_track_peak),
        );
        this.analyzing.set(false);
        this.changed.emit();
        this.toast.success('ReplayGain loudness analyzed.');
      },
      error: (err: unknown) => {
        this.analyzing.set(false);
        this.error.set(
          err instanceof HttpErrorResponse
            ? err.error?.detail || err.message
            : 'ReplayGain analysis failed.',
        );
      },
    });
  }
}