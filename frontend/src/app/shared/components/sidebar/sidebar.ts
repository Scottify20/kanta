import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';
import {
  LucideChevronRight,
  LucideLayoutGrid,
  LucideSettings,
  LucideDisc3,
} from '@lucide/angular';

import { LibraryToolsService } from '../../../features/settings/data-access/library-tools.service';
import { LayoutService } from '../../services/layout.service';
import { OverlayScrollbarService } from '../../services/overlay-scrollbar.service';
import { EdgeRevealDetector } from '../../util/edge-reveal';

@Component({
  selector: 'app-sidebar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterLink,
    RouterLinkActive,
    LucideChevronRight,
    LucideLayoutGrid,
    LucideSettings,
    LucideDisc3,
  ],
  templateUrl: './sidebar.html',
  styleUrl: './sidebar.scss',
})
export class Sidebar {
  readonly layout = inject(LayoutService);
  protected readonly libraryTools = inject(LibraryToolsService);
  private readonly scrollbar = inject(OverlayScrollbarService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly edgeTabEl = viewChild<ElementRef<HTMLElement>>('edgeTab');

  private readonly hovered = signal(false);
  private readonly focusInside = signal(false);
  readonly approaching = signal(false);
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;

  readonly open = computed(
    () =>
      !this.layout.dragActive() &&
      (this.hovered() || this.focusInside() || this.layout.sidebarOpen()),
  );

  private readonly edgeSensor = new EdgeRevealDetector({
    edge: 'left',
    isOpen: () => this.open(),
    isSuppressed: () =>
      this.layout.dragActive() ||
      this.scrollbar.dragging() ||
      !!document.querySelector(
        '.kanta-popup-pane .popup-content:not(.leaving), .cdk-overlay-pane [role="dialog"]',
      ),
    getTabElement: () => this.edgeTabEl()?.nativeElement ?? null,
    onApproachChange: (near) => this.approaching.set(near),
    onTrigger: () => this.openFromEdge(),
  });

  constructor() {
    this.edgeSensor.attach();
    this.libraryTools.syncActiveTasks();
    this.destroyRef.onDestroy(() => {
      this.edgeSensor.destroy();
      if (this.leaveTimer) clearTimeout(this.leaveTimer);
    });
  }

  openFromEdge(): void {
    if (this.layout.dragActive()) return;
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
    this.hovered.set(true);
  }

  onRailEnter(): void {
    if (this.layout.dragActive()) return;
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
    this.hovered.set(true);
  }

  onPointerLeave(): void {
    if (this.leaveTimer) clearTimeout(this.leaveTimer);
    this.leaveTimer = setTimeout(() => {
      this.leaveTimer = null;
      this.hovered.set(false);
      if (this.layout.sidebarOpen()) this.layout.closeSidebar();
    }, 180);
  }

  onFocusIn(): void {
    this.focusInside.set(true);
  }

  onFocusOut(event: FocusEvent): void {
    const host = event.currentTarget as HTMLElement | null;
    const next = event.relatedTarget as Node | null;
    if (!host || !next || !host.contains(next)) {
      this.focusInside.set(false);
    }
  }

  dismiss(): void {
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
    this.hovered.set(false);
    this.focusInside.set(false);
    this.layout.closeSidebar();
  }
}