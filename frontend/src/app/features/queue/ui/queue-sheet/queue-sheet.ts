import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  OnInit,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  LucideChevronLeft,
  LucideCrosshair,
  LucideFilePlus,
  LucideFolderPlus,
  LucidePause,
  LucidePin,
  LucidePlay,
  LucideRefreshCw,
  LucideTrash2,
} from '@lucide/angular';

import { firstValueFrom } from 'rxjs';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { DragKind, LayoutService } from '../../../../core/shell/layout.service';
import { SongsService } from '../../../../core/api/songs.service';
import { PitchGuideService } from '../../../../core/audio/pitch-guide.service';
import { VoiceFxEngineService } from '../../../../core/audio/voice-fx-engine.service';
import { CatalogService } from '../../../../core/catalog/catalog.service';
import { CatalogToolsService } from '../../../../core/catalog/catalog-tools.service';
import { OverlayScrollbarService } from '../../../../core/shell/overlay-scrollbar.service';
import { PartySessionService } from '../../../../core/party/party-session.service';
import { PlaybackActions } from '../../../../core/playback/playback-actions.service';
import { ToastService } from '../../../../core/shell/toast.service';
import { EdgeRevealDetector } from '../../../../shared/util/edge-reveal';
import { QueueItem } from '../../../../core/catalog/queue.models';
import { QueueService } from '../../../../core/catalog/queue.service';
import { QueueImportService, UPLOAD_TASK_PREFIX } from '../../../../core/catalog/queue-import.service';
import { KaraokeQueueSection } from './karaoke-queue-section/karaoke-queue-section';
import { ProcessingQueueSection } from './processing-queue-section/processing-queue-section';

const formatPlaytime = (seconds: number): string => {
  const total = Math.round(seconds);
  if (total <= 0) return '';
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours) return `${hours} hr ${minutes} min`;
  return minutes ? `${minutes} min ${total % 60} s` : `${total} s`;
};

const ACTIVE_STATUSES = new Set(['pending', 'processing', 'paused', 'cancelling']);
const LEAVE_CLOSE_DELAY_MS = 180;
const REMOTE_OPEN_GRACE_MS = 1500;

@Component({
  selector: 'app-queue-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    KaraokeQueueSection,
    ProcessingQueueSection,
    Tooltip,
    LucideChevronLeft,
    LucideCrosshair,
    LucideTrash2,
    LucideFolderPlus,
    LucideFilePlus,
    LucidePin,
    LucidePlay,
    LucidePause,
    LucideRefreshCw,
  ],
  templateUrl: './queue-sheet.html',
  styleUrl: './queue-sheet.scss',
})
export class QueueSheet implements OnInit, AfterViewInit {
  private readonly shellEl = viewChild<ElementRef<HTMLElement>>('shellEl');
  private readonly edgeTabEl = viewChild<ElementRef<HTMLElement>>('queueEdgeTab');
  private readonly tabsEl = viewChild<ElementRef<HTMLElement>>('tabsEl');
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('tabBtn');
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private readonly folderInput = viewChild<ElementRef<HTMLInputElement>>('folderInput');
  readonly karaokeSection = viewChild(KaraokeQueueSection);
  readonly processingSection = viewChild(ProcessingQueueSection);

  readonly activeTab = signal<'karaoke' | 'processing'>('karaoke');
  readonly indicatorLeft = signal(0);
  readonly indicatorWidth = signal(0);
  readonly indicatorReady = signal(false);
  readonly approaching = signal(false);

  private browseTarget: 'karaoke' | 'processing' = 'karaoke';
  private readonly queueService = inject(QueueService);
  private readonly importer = inject(QueueImportService);
  private readonly library = inject(CatalogService);
  private readonly libraryTools = inject(CatalogToolsService);
  private readonly songsService = inject(SongsService);
  private readonly pitchGuide = inject(PitchGuideService);
  private readonly voiceFx = inject(VoiceFxEngineService);
  private readonly toast = inject(ToastService);
  private readonly scrollbar = inject(OverlayScrollbarService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly layout = inject(LayoutService);
  protected readonly party = inject(PartySessionService);
  private readonly playbackActions = inject(PlaybackActions);
  private readonly lastStatus = new Map<string, string>();
  private lastCompletedSeq: number | null = null;

  private isReordering = false;
  private reorderLockTimer: ReturnType<typeof setTimeout> | null = null;
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private measureFrame: number | null = null;
  private readyFrame: number | null = null;
  private pointerEnteredSinceOpen = false;
  private openedAtMs = 0;

  readonly activeTaskId = input<string | null>(null);
  readonly playbackActive = input(false);
  readonly dragKind = input<DragKind | null>(null);
  readonly hideProcessingQueue = input(false);

  readonly focusInside = signal(false);
  readonly open = computed(() => this.layout.queueOpen() || this.focusInside());
  readonly pinned = this.layout.queuePinned;

  private readonly edgeSensor = new EdgeRevealDetector({
    edge: 'right',
    isOpen: () => this.open(),
    isSuppressed: () =>
      this.layout.dragActive() ||
      this.scrollbar.dragging() ||
      this.hasBlockingInteraction() ||
      this.hasActiveModal(),
    getTabElement: () => this.edgeTabEl()?.nativeElement ?? null,
    onApproachChange: (near) => this.ngZone.run(() => this.approaching.set(near)),
    onTrigger: () => this.ngZone.run(() => this.openFromEdge()),
  });

  readonly effectiveTab = computed<'karaoke' | 'processing'>(() => {
    if (this.hideProcessingQueue() || this.dragKind() === 'songs') return 'karaoke';
    if (this.dragKind() === 'files') return 'processing';
    return this.activeTab();
  });

  readonly karaokeItems = signal<QueueItem[]>([]);
  readonly processingItems = signal<QueueItem[]>([]);

  readonly karaokeView = computed(() => {
    const base = this.karaokeItems();
    const known = new Set(base.map((item) => item.task_id));
    const pendingKaraoke = this.importer
      .uploads()
      .filter((item) => item.priority === 1 && !known.has(item.task_id));
    return pendingKaraoke.length ? [...base, ...pendingKaraoke] : base;
  });

  readonly karaokeTotalSeconds = computed(() =>
    this.karaokeView()
      .filter((item) => !['failed', 'cancelled', 'cancelling'].includes(item.status))
      .reduce((sum, item) => sum + (item.duration_seconds ?? 0), 0),
  );
  readonly karaokeTotalLabel = computed(() => formatPlaytime(this.karaokeTotalSeconds()));

  readonly processingPaused = signal(false);
  readonly processingView = computed(() => {
    const base = this.processingItems().filter((item) => ACTIVE_STATUSES.has(item.status));
    const known = new Set(base.map((item) => item.task_id));
    return [...base, ...this.importer.uploads().filter((item) => !known.has(item.task_id))];
  });

  readonly processingQueuedCount = computed(() => this.processingView().length);
  readonly processingActiveCount = computed(
    () =>
      this.processingView().filter((item) => item.status === 'processing' || item.status === 'pending')
        .length,
  );
  readonly hasProcessingActivity = computed(
    () => this.processingActiveCount() > 0 || (this.processingPaused() && this.processingView().length > 0),
  );
  readonly processingActivityPaused = computed(
    () => this.processingPaused() && this.processingActiveCount() === 0 && this.processingView().length > 0,
  );

  readonly trackSelected = output<QueueItem>();

  constructor() {
    this.ngZone.runOutsideAngular(() => this.edgeSensor.attach());

    effect(() => {
      const kind = this.dragKind();
      if (kind === 'songs' || this.hideProcessingQueue()) {
        untracked(() => this.activeTab.set('karaoke'));
      } else if (kind === 'files') {
        untracked(() => this.activeTab.set('processing'));
      }
    });

    effect(() => {
      this.effectiveTab();
      this.karaokeView().length;
      this.processingActiveCount();
      this.open();
      this.scheduleIndicatorMeasure();
    });

    effect((onCleanup) => {
      const isOpen = this.open();
      if (isOpen) {
        this.openedAtMs = performance.now();
      } else {
        this.pointerEnteredSinceOpen = false;
      }

      const shouldAutoHide = isOpen && !this.pinned() && !this.layout.dragActive();
      if (!shouldAutoHide) return;

      const onPointerMove = (event: PointerEvent): void => {
        if (this.hasBlockingInteraction() || this.isPointerInsideKeepOpenZone(event)) {
          this.pointerEnteredSinceOpen = true;
          this.clearLeaveTimer();
          return;
        }
        if (
          !this.pointerEnteredSinceOpen &&
          performance.now() - this.openedAtMs < REMOTE_OPEN_GRACE_MS
        ) {
          return;
        }
        this.scheduleLeaveClose(LEAVE_CLOSE_DELAY_MS);
      };

      const onWindowLeave = (): void => {
        if (this.hasBlockingInteraction()) return;
        this.scheduleLeaveClose(LEAVE_CLOSE_DELAY_MS);
      };

      this.ngZone.runOutsideAngular(() => {
        document.addEventListener('pointermove', onPointerMove, { passive: true });
        document.documentElement.addEventListener('mouseleave', onWindowLeave);
      });

      onCleanup(() => {
        document.removeEventListener('pointermove', onPointerMove);
        document.documentElement.removeEventListener('mouseleave', onWindowLeave);
      });
    });

    this.destroyRef.onDestroy(() => {
      this.edgeSensor.destroy();
      this.clearLeaveTimer();
      if (this.reorderLockTimer) clearTimeout(this.reorderLockTimer);
      this.resizeObserver?.disconnect();
      if (this.measureFrame !== null) cancelAnimationFrame(this.measureFrame);
      if (this.readyFrame !== null) cancelAnimationFrame(this.readyFrame);
    });
  }

  ngOnInit(): void {
    this.layout.queueTabRequest$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((tab) => {
      if (this.hideProcessingQueue() && tab === 'processing') return;
      this.activeTab.set(tab);
    });

    this.queueService.queue$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((snapshot) => {
      const ext = snapshot as typeof snapshot & {
        completed_seq?: number;
        last_completed?: { task_id: string; title: string; artist: string } | null;
      };
      const completedChanged =
        typeof ext.completed_seq === 'number' &&
        this.lastCompletedSeq !== null &&
        ext.completed_seq > this.lastCompletedSeq;
      if (typeof ext.completed_seq === 'number') {
        this.lastCompletedSeq = ext.completed_seq;
      }

      const announcedInList = this.announceCompleted([
        ...snapshot.processing_queue,
        ...snapshot.karaoke_queue,
      ]);

      if (completedChanged) {
        if (!announcedInList && ext.last_completed?.title) {
          this.toast.notify({
            slotKey: 'queue-complete',
            kind: 'success',
            eyebrow: 'Processing complete',
            message: ext.last_completed.title,
            icon: 'sparkles',
            durationMs: 4400,
          });
        }
        void this.library.load(true);
        this.libraryTools.refreshStats(true);
        const lastDone = ext.last_completed as
          | { task_id: string; title: string; artist: string; album?: string }
          | null
          | undefined;
        if (lastDone) {
          void this.refreshActiveSongIfMatched(lastDone.artist, lastDone.album, lastDone.title);
        }
      }

      this.processingItems.set(snapshot.processing_queue);
      this.importer.reconcile(snapshot);
      this.processingPaused.set(snapshot.processing_paused ?? false);

      if (this.isReordering) {
        this.karaokeItems.update((current) =>
          current.map((item) => {
            const updated = snapshot.karaoke_queue.find((s) => s.task_id === item.task_id);
            return updated ? { ...updated } : item;
          }),
        );
        return;
      }

      this.karaokeItems.set([...snapshot.karaoke_queue]);
    });
  }

  ngAfterViewInit(): void {
    const container = this.tabsEl()?.nativeElement;
    if (container && typeof ResizeObserver !== 'undefined') {
      this.ngZone.runOutsideAngular(() => {
        this.resizeObserver = new ResizeObserver(() => this.scheduleIndicatorMeasure());
        this.resizeObserver.observe(container);
      });
    }
    this.measureIndicator(true);
  }

  openFromEdge(): void {
    if (this.hasActiveModal()) return;
    this.clearLeaveTimer();
    this.pointerEnteredSinceOpen = true;
    this.layout.setQueueHovered(true);
  }

  onPointerEnter(): void {
    if (this.hasActiveModal()) return;
    this.clearLeaveTimer();
    this.pointerEnteredSinceOpen = true;
    if (this.layout.dragActive()) return;
    this.layout.setQueueHovered(true);
  }

  onPointerLeave(): void {
    if (this.pinned() || this.layout.dragActive() || this.hasBlockingInteraction()) return;
    this.scheduleLeaveClose(LEAVE_CLOSE_DELAY_MS);
  }

  onDrawerDrop(): void {
    this.clearLeaveTimer();
    this.pointerEnteredSinceOpen = true;
    this.layout.setQueueHovered(true);
  }

  onFocusIn(event: FocusEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const isTextField =
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement &&
        !['checkbox', 'radio', 'button', 'submit', 'file'].includes(target.type));
    if (!isTextField && !target.matches(':focus-visible')) return;
    this.clearLeaveTimer();
    this.focusInside.set(true);
  }

  onFocusOut(event: FocusEvent): void {
    const host = event.currentTarget as HTMLElement | null;
    const next = event.relatedTarget as Node | null;
    if (!host || !next || !host.contains(next)) {
      this.focusInside.set(false);
    }
  }

  setTab(tab: 'karaoke' | 'processing'): void {
    this.activeTab.set(tab);
    this.layout.clearQueueSelection$.next();
    this.layout.clearProcessingSelection$.next();
  }

  toggleRoundRobin(enabled: boolean): void {
    this.party.setRoundRobinEnabled(enabled);
    if (enabled) {
      void this.playbackActions.reorderQueueRoundRobin();
    }
  }

  clearQueue(priority: 1 | 2): void {
    if (priority === 1) {
      this.importer.cancelAllUploads(1);
      this.karaokeItems.set([]);
      this.karaokeSection()?.clearSelection();
    } else {
      this.importer.cancelAllUploads();
      this.processingSection()?.clearSelection();
    }
    this.queueService.clearQueue(priority).subscribe({
      error: (error: unknown) => {
        const detail =
          error instanceof HttpErrorResponse && typeof error.error?.detail === 'string'
            ? ` ${error.error.detail}`
            : '';
        this.toast.error(`Could not clear the queue.${detail}`);
        this.queueService.refresh();
      },
    });
  }

  toggleProcessingPause(): void {
    (this.processingPaused() ? this.queueService.resumeAll() : this.queueService.pauseAll()).subscribe();
  }

  reorderKaraoke(taskIds: string[]): void {
    const map = new Map(this.karaokeItems().map((item) => [item.task_id, item]));
    const next = taskIds.map((id) => map.get(id)!).filter(Boolean);
    this.karaokeItems.set(next);

    this.lockReorder();
    this.queueService.reorderKaraokeTracks(taskIds).subscribe({
      next: () => this.unlockReorder(450),
      error: () => {
        this.unlockReorder(0);
        this.queueService.refresh();
      },
    });
  }

  reorderProcessing(taskIds: string[]): void {
    const map = new Map(this.processingItems().map((item) => [item.task_id, item]));
    const next = taskIds.map((id) => map.get(id)!).filter(Boolean);
    this.processingItems.set(next);

    this.queueService.reorderProcessingTracks(taskIds).subscribe({
      error: () => this.queueService.refresh(),
    });
  }

  pause(item: QueueItem): void {
    if (item.task_id.startsWith(UPLOAD_TASK_PREFIX)) return;
    this.queueService.pauseTrack(item.task_id).subscribe();
  }

  resume(item: QueueItem): void {
    if (item.task_id.startsWith(UPLOAD_TASK_PREFIX)) return;
    this.queueService.resumeTrack(item.task_id).subscribe();
  }

  remove(item: QueueItem, queue: 'karaoke' | 'processing'): void {
    if (item.task_id.startsWith(UPLOAD_TASK_PREFIX)) {
      this.importer.cancelUpload(item.task_id);
      return;
    }
    if (queue === 'karaoke') {
      this.karaokeItems.update((items) => items.filter((i) => i.task_id !== item.task_id));
      this.queueService.removeKaraokeTrack(item.task_id).subscribe();
    } else {
      this.queueService.removeTrack(item.task_id).subscribe();
    }
  }

  browseFiles(target: 'karaoke' | 'processing'): void {
    this.browseTarget = target;
    this.fileInput()?.nativeElement.click();
  }

  browseFolder(): void {
    this.browseTarget = 'processing';
    this.folderInput()?.nativeElement.click();
  }

  onFilesChosen(input: HTMLInputElement, folder = false): void {
    if (input.files?.length) {
      void this.importer.importFiles(Array.from(input.files), this.browseTarget, folder);
    }
    input.value = '';
  }

  addFiles(files: File[], targetQueue: 'karaoke' | 'processing'): void {
    void this.importer.importFiles(files, targetQueue, false);
  }

  private isPointerInsideKeepOpenZone(event: PointerEvent): boolean {
    const shell = this.shellEl()?.nativeElement;
    if (shell) {
      const rect = shell.getBoundingClientRect();
      if (
        event.clientX >= rect.left - 8 &&
        event.clientX <= window.innerWidth &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      ) {
        return true;
      }
    }
    const target = event.target as Element | null;
    return !!target?.closest(
      '.cdk-overlay-pane:not(.kanta-tooltip-pane), [role="dialog"], .kanta-overlay-scrollbar-thumb',
    );
  }

  private hasActiveModal(): boolean {
    return !!document.querySelector(
      '[aria-modal="true"]:not(.leaving)',
    );
  }

  private hasBlockingInteraction(): boolean {
    if (this.scrollbar.dragging()) return true;
    if (this.karaokeSection()?.drag.active() || this.processingSection()?.drag.active()) {
      return true;
    }
    if (this.karaokeSection()?.marqueeBox() || this.processingSection()?.marqueeBox()) {
      return true;
    }
    return !!document.querySelector(
      '.kanta-popup-pane .popup-content:not(.leaving), .kanta-submenu-pane .submenu-flyout:not(.is-leaving), .cdk-overlay-pane [role="dialog"]',
    );
  }

  private scheduleLeaveClose(delayMs: number): void {
    if (this.leaveTimer) return;
    this.leaveTimer = setTimeout(() => {
      this.leaveTimer = null;
      if (
        untracked(() => this.pinned()) ||
        untracked(() => this.layout.dragActive()) ||
        this.hasBlockingInteraction()
      ) {
        return;
      }
      this.ngZone.run(() => {
        this.focusInside.set(false);
        const shell = this.shellEl()?.nativeElement;
        const active = document.activeElement as HTMLElement | null;
        if (shell && active && shell.contains(active)) {
          active.blur();
        }
        this.layout.setQueueHovered(false);
      });
    }, delayMs);
  }

  private clearLeaveTimer(): void {
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
  }

  private scheduleIndicatorMeasure(): void {
    if (this.measureFrame !== null) return;
    this.ngZone.runOutsideAngular(() => {
      this.measureFrame = requestAnimationFrame(() => {
        this.measureFrame = null;
        this.measureIndicator(false);
      });
    });
  }

  private measureIndicator(initial: boolean): void {
    const buttons = untracked(() => this.tabButtons());
    const activeId = untracked(() => this.effectiveTab());
    const activeEl = buttons.find(
      (ref) => ref.nativeElement.dataset['tab'] === activeId,
    )?.nativeElement;
    if (!activeEl) return;

    const nextLeft = activeEl.offsetLeft;
    const nextWidth = activeEl.offsetWidth;
    const changed =
      nextLeft !== untracked(() => this.indicatorLeft()) ||
      nextWidth !== untracked(() => this.indicatorWidth());

    if (changed) {
      this.ngZone.run(() => {
        this.indicatorLeft.set(nextLeft);
        this.indicatorWidth.set(nextWidth);
      });
    }

    if (initial && !untracked(() => this.indicatorReady())) {
      this.ngZone.runOutsideAngular(() => {
        this.readyFrame = requestAnimationFrame(() => {
          this.readyFrame = null;
          this.ngZone.run(() => this.indicatorReady.set(true));
        });
      });
    }
  }

  private lockReorder(): void {
    this.isReordering = true;
    if (this.reorderLockTimer) clearTimeout(this.reorderLockTimer);
  }

  private unlockReorder(delayMs = 0): void {
    if (this.reorderLockTimer) clearTimeout(this.reorderLockTimer);
    this.reorderLockTimer = setTimeout(() => {
      this.isReordering = false;
    }, delayMs);
  }

  private announceCompleted(items: QueueItem[]): boolean {
    let anyCompleted = false;
    for (const item of items) {
      const previous = this.lastStatus.get(item.task_id);
      if (previous && ACTIVE_STATUSES.has(previous) && item.status === 'completed') {
        this.toast.notify({
          slotKey: 'queue-complete',
          kind: 'success',
          eyebrow: 'Processing complete',
          message: item.title || item.raw_title,
          icon: 'sparkles',
          durationMs: 4400,
        });
        void this.refreshActiveSongIfMatched(item.artist, item.album, item.title);
        anyCompleted = true;
      }
      this.lastStatus.set(item.task_id, item.status);
    }
    if (anyCompleted) {
      void this.library.load(true);
      this.libraryTools.refreshStats(true);
    }
    return anyCompleted;
  }

  private async refreshActiveSongIfMatched(
    artist?: string | null,
    album?: string | null,
    title?: string | null,
  ): Promise<void> {
    const active = this.songsService.currentSong();
    if (!active || !artist || !title) return;
    if (
      active.artist.toLowerCase() !== artist.toLowerCase() ||
      active.title.toLowerCase() !== title.toLowerCase() ||
      (album && active.album.toLowerCase() !== album.toLowerCase())
    ) {
      return;
    }
    try {
      const fresh = await firstValueFrom(
        this.songsService.getManifest(active.artist, active.album, active.title),
      );
      const stillActive = this.songsService.currentSong();
      if (
        stillActive &&
        stillActive.artist === active.artist &&
        stillActive.album === active.album &&
        stillActive.title === active.title
      ) {
        this.songsService.setNowPlaying(fresh, this.songsService.currentQueueTaskId());
        this.pitchGuide.invalidateSong(fresh, true);
        this.voiceFx.invalidateSongProfile(fresh, true);
      }
    } catch {
      // Best-effort live playback refresh.
    }
  }
}