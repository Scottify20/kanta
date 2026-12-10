import { CdkConnectedOverlay, CdkOverlayOrigin, ConnectedPosition } from '@angular/cdk/overlay';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  ViewEncapsulation,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { LucideCheck, LucideChevronDown } from '@lucide/angular';

export interface DropdownOption<T = string> {
  value: T;
  label: string;
  badge?: string;
  hint?: string;
  disabled?: boolean;
}

@Component({
  selector: 'app-dropdown',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CdkConnectedOverlay, CdkOverlayOrigin, LucideChevronDown, LucideCheck],
  templateUrl: './dropdown.html',
  styleUrl: './dropdown.scss',
  encapsulation: ViewEncapsulation.None,
})
export class Dropdown<T = string> {
  readonly options = input.required<readonly DropdownOption<T>[]>();
  readonly value = input<T | null>(null);
  readonly label = input<string | null>(null);
  readonly placeholder = input('Select…');
  readonly disabled = input(false);
  readonly valueChange = output<T>();

  readonly open = signal(false);
  readonly menuWidth = signal(0);

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly triggerBtn = viewChild<ElementRef<HTMLButtonElement>>('triggerBtn');
  private readonly overlayEl = viewChild<ElementRef<HTMLElement>>('overlayEl');

  readonly positions: ConnectedPosition[] = [
    { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 6 },
    { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -6 },
  ];

  readonly selectedOption = computed(
    () => this.options().find((o) => o.value === this.value()) ?? null,
  );

  toggle(event: MouseEvent): void {
    event.stopPropagation();
    if (this.disabled()) return;
    if (this.open()) {
      this.close(event.detail === 0);
      return;
    }
    this.openMenu(event.detail === 0, false);
  }

  onTriggerKeydown(event: KeyboardEvent): void {
    if (this.disabled()) return;

    if (!this.open()) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        this.openMenu(true, event.key === 'ArrowUp');
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
    } else if (event.key === 'Tab' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      this.focusInitialOption(true, event.shiftKey || event.key === 'ArrowUp');
    }
  }

  onOverlayKeydown(event: KeyboardEvent): void {
    if (!this.open()) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
      return;
    }

    const items = this.getOptionButtons();
    if (!items.length) return;

    const active = document.activeElement as HTMLElement | null;
    const currentIdx = active ? items.indexOf(active as HTMLButtonElement) : -1;

    if (event.key === 'Tab' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const backward = event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey);
      let nextIdx: number;
      if (currentIdx === -1) {
        const selectedIdx = items.findIndex((el) => el.classList.contains('selected'));
        nextIdx = selectedIdx >= 0 ? selectedIdx : backward ? items.length - 1 : 0;
      } else {
        nextIdx = (currentIdx + (backward ? -1 : 1) + items.length) % items.length;
      }
      this.focusOption(items[nextIdx]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      this.focusOption(items[0]);
    } else if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      this.focusOption(items[items.length - 1]);
    }
  }

  pick(opt: DropdownOption<T>, event: MouseEvent): void {
    event.stopPropagation();
    if (opt.disabled || this.disabled()) return;
    this.valueChange.emit(opt.value);
    this.close(event.detail === 0);
  }

  @HostListener('document:pointerdown', ['$event'])
  onOutside(event: PointerEvent): void {
    if (!this.open()) return;
    const target = event.target as Node;
    const overlay = this.overlayEl()?.nativeElement;
    if (!this.host.nativeElement.contains(target) && !overlay?.contains(target)) {
      this.open.set(false);
    }
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(event: Event): void {
    if (!this.open()) return;
    event.preventDefault();
    event.stopPropagation();
    this.close(true);
  }

  private openMenu(focusItem: boolean, fromEnd: boolean): void {
    this.menuWidth.set(Math.round(this.host.nativeElement.getBoundingClientRect().width));
    this.open.set(true);
    requestAnimationFrame(() => {
      if (!this.open()) return;
      this.focusInitialOption(focusItem, fromEnd);
    });
  }

  private close(restoreFocus: boolean): void {
    this.open.set(false);
    if (restoreFocus) {
      requestAnimationFrame(() => {
        this.triggerBtn()?.nativeElement.focus({ preventScroll: true });
      });
    }
  }

  private focusInitialOption(focusItem: boolean, fromEnd: boolean): void {
    const overlay = this.overlayEl()?.nativeElement;
    if (!overlay || !overlay.isConnected) return;

    if (!focusItem) {
      overlay.focus({ preventScroll: true });
      return;
    }

    const items = this.getOptionButtons();
    if (!items.length) {
      overlay.focus({ preventScroll: true });
      return;
    }

    const selected = items.find((el) => el.classList.contains('selected'));
    const target = selected ?? (fromEnd ? items[items.length - 1] : items[0]);
    this.focusOption(target);
  }

  private focusOption(btn: HTMLButtonElement): void {
    btn.focus({ preventScroll: true });
    btn.scrollIntoView({ block: 'nearest' });
  }

  private getOptionButtons(): HTMLButtonElement[] {
    const overlay = this.overlayEl()?.nativeElement;
    if (!overlay || !overlay.isConnected) return [];
    return Array.from(
      overlay.querySelectorAll<HTMLButtonElement>('button.kanta-dropdown-item:not(:disabled)'),
    ).filter((el) => el.getClientRects().length > 0);
  }
}