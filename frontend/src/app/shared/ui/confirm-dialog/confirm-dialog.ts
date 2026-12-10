import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  Injector,
  afterNextRender,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { LucideTrash2, LucideTriangleAlert, LucideX } from '@lucide/angular';

import { getFocusableElements, trapTabFocus } from '../../util/focus-trap';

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

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly previousFocus =
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  constructor() {
    afterNextRender(
      () => {
        const cancelBtn = this.host.nativeElement.querySelector<HTMLElement>('.btn-cancel');
        const fallback = getFocusableElements(this.host.nativeElement)[0];
        (cancelBtn ?? fallback)?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );

    this.destroyRef.onDestroy(() => {
      const prev = this.previousFocus;
      if (
        prev?.isConnected &&
        (document.activeElement === document.body ||
          this.host.nativeElement.contains(document.activeElement))
      ) {
        prev.focus({ preventScroll: true });
      }
    });
  }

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

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.cancel();
      return;
    }

    if (event.key === 'Tab') {
      trapTabFocus(event, this.host.nativeElement);
    }
  }
}