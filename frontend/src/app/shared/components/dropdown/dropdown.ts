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
} from '@angular/core';
import { LucideCheck, LucideChevronDown } from '@lucide/angular';

export interface DropdownOption<T = string> {
  value: T;
  label: string;
  badge?: string;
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
  readonly placeholder = input('Select…');
  readonly disabled = input(false);
  readonly valueChange = output<T>();

  readonly open = signal(false);
  readonly menuWidth = signal(0);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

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
    if (!this.open()) {
      this.menuWidth.set(Math.round(this.host.nativeElement.getBoundingClientRect().width));
    }
    this.open.update((v) => !v);
  }

  pick(val: T, event: MouseEvent): void {
    event.stopPropagation();
    this.valueChange.emit(val);
    this.open.set(false);
  }

  @HostListener('document:pointerdown', ['$event'])
  onOutside(event: PointerEvent): void {
    if (!this.open()) return;
    const target = event.target as Node;
    const inMenu = target instanceof Element && !!target.closest('.kanta-dropdown-overlay');
    if (!this.host.nativeElement.contains(target) && !inMenu) {
      this.open.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.open()) this.open.set(false);
  }
}