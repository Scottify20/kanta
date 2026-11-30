import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  input,
  output,
  signal,
} from '@angular/core';
import { LucideTrash2, LucideTriangleAlert, LucideX } from '@lucide/angular';

@Component({
  selector: 'app-confirm-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideTrash2, LucideTriangleAlert, LucideX],
  templateUrl: './confirm-dialog.html',
  styleUrl: './confirm-dialog.scss',
})
export class ConfirmDialog {
  readonly title = input('Confirm action');
  readonly message = input('');
  readonly detail = input('');
  readonly confirmLabel = input('Delete');
  readonly cancelLabel = input('Cancel');
  readonly danger = input(true);

  readonly confirmed = output<void>();
  readonly cancelled = output<void>();

  readonly closing = signal(false);

  confirm(): void {
    if (this.closing()) return;
    this.closing.set(true);
    setTimeout(() => this.confirmed.emit(), 140);
  }

  cancel(): void {
    if (this.closing()) return;
    this.closing.set(true);
    setTimeout(() => this.cancelled.emit(), 140);
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
  }
}