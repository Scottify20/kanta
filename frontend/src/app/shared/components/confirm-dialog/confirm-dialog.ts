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

const DIALOG_FOCUSABLE =
  'button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex="-1"])';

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
        const fallback = this.getFocusableElements()[0];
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
      const focusables = this.getFocusableElements();
      if (!focusables.length) return;
      event.preventDefault();
      event.stopPropagation();

      const active = document.activeElement as HTMLElement | null;
      const idx = active ? focusables.indexOf(active) : -1;
      const nextIdx =
        idx === -1
          ? event.shiftKey
            ? focusables.length - 1
            : 0
          : (idx + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
      focusables[nextIdx].focus({ preventScroll: true });
    }
  }

  private getFocusableElements(): HTMLElement[] {
    return Array.from(
      this.host.nativeElement.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE),
    ).filter((el) => el.getClientRects().length > 0);
  }
}