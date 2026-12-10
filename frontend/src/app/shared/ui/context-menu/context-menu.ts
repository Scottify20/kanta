import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  ViewEncapsulation,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { LucideChevronLeft } from '@lucide/angular';

export interface SubmenuNav {
  id: string;
  title: string;
}

const VIEWPORT_MARGIN = 12;

@Component({
  selector: 'app-context-menu',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideChevronLeft],
  templateUrl: './context-menu.html',
  styleUrl: './context-menu.scss',
  encapsulation: ViewEncapsulation.None,
  exportAs: 'contextMenu',
})
export class ContextMenu {
  readonly x = input<number | null>(null);
  readonly y = input<number | null>(null);
  readonly minWidth = input('13.5rem');
  readonly maxWidth = input<string | null>(null);
  readonly ariaLabel = input('Context options');
  readonly background = input<string | null>(null);

  readonly viewChange = output<string>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly isFloating = computed(() => this.x() !== null && this.y() !== null);

  private readonly navStack = signal<SubmenuNav[]>([]);
  readonly currentView = computed(() => {
    const stack = this.navStack();
    return stack.length > 0 ? stack[stack.length - 1].id : 'root';
  });
  readonly currentTitle = computed(() => {
    const stack = this.navStack();
    return stack.length > 0 ? stack[stack.length - 1].title : '';
  });
  readonly isSubmenu = computed(() => this.navStack().length > 0);

  constructor() {
    effect(() => {
      const px = this.x();
      const py = this.y();
      if (px === null || py === null) return;
      requestAnimationFrame(() => this.clampFloatingPosition(px, py));
    });
  }

  @HostListener('document:keydown', ['$event'])
  onFloatingKeydown(event: KeyboardEvent): void {
    if (!this.isFloating()) return;

    const key = event.key;
    if (
      key !== 'Tab' &&
      key !== 'ArrowDown' &&
      key !== 'ArrowUp' &&
      key !== 'Home' &&
      key !== 'End'
    ) {
      return;
    }

    const items = this.getFocusableItems();
    if (!items.length) return;

    event.preventDefault();
    event.stopPropagation();

    const active = document.activeElement as HTMLElement | null;
    const idx = active ? items.indexOf(active) : -1;

    let target: HTMLElement;
    if (key === 'Home') {
      target = items[0];
    } else if (key === 'End') {
      target = items[items.length - 1];
    } else {
      const backward = key === 'ArrowUp' || (key === 'Tab' && event.shiftKey);
      const nextIdx =
        idx === -1
          ? backward
            ? items.length - 1
            : 0
          : (idx + (backward ? -1 : 1) + items.length) % items.length;
      target = items[nextIdx];
    }

    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest' });
  }

  private clampFloatingPosition(clientX: number, clientY: number): void {
    const el = this.host.nativeElement.querySelector<HTMLElement>('.context-menu-list.is-floating');
    if (!el || !el.isConnected) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const flipX = clientX + rect.width + VIEWPORT_MARGIN > vw;
    const flipY = clientY + rect.height + VIEWPORT_MARGIN > vh;

    const left = flipX
      ? Math.max(VIEWPORT_MARGIN, clientX - rect.width)
      : Math.min(vw - rect.width - VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, clientX));
    const top = flipY
      ? Math.max(VIEWPORT_MARGIN, clientY - rect.height)
      : Math.min(vh - rect.height - VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, clientY));

    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.transformOrigin = `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`;
  }

  openSubmenu(viewId: string, title = 'Back'): void {
    const hadFocus = this.host.nativeElement.contains(document.activeElement);
    this.navStack.update((stack) => [...stack, { id: viewId, title }]);
    this.viewChange.emit(viewId);
    if (hadFocus) {
      requestAnimationFrame(() => this.getFocusableItems()[0]?.focus({ preventScroll: true }));
    }
  }

  back(): void {
    const hadFocus = this.host.nativeElement.contains(document.activeElement);
    this.navStack.update((stack) => stack.slice(0, -1));
    this.viewChange.emit(this.currentView());
    if (hadFocus) {
      requestAnimationFrame(() => this.getFocusableItems()[0]?.focus({ preventScroll: true }));
    }
  }

  reset(): void {
    this.navStack.set([]);
    this.viewChange.emit('root');
  }

  isView(id: string): boolean {
    return this.currentView() === id;
  }

  onMouseDown(event: MouseEvent): void {
    if (this.isFloating()) {
      event.preventDefault();
    }
  }

  onClick(event: MouseEvent): void {
    if (this.isFloating()) {
      event.stopPropagation();
    }
  }

  private getFocusableItems(): HTMLElement[] {
    const list = this.host.nativeElement.querySelector<HTMLElement>('.context-menu-list');
    if (!list || !list.isConnected) return [];
    return Array.from(
      list.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]'),
    ).filter((el) => el.getClientRects().length > 0);
  }
}