import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { LucideFolderPlus } from '@lucide/angular';

import { QueueItem } from '../../../../../core/catalog/queue.models';
import { QueueTrackSummary } from '../../queue-track-summary/queue-track-summary';
import { QueueItemActions } from '../../queue-item-actions/queue-item-actions';
import { LayoutService } from '../../../../../core/shell/layout.service';
import {
  MarqueeBox,
  MarqueeController,
  applyExplorerClick,
} from '../../../../../shared/util/explorer-selection';
import { VerticalQueueDragController } from '../../../../../shared/util/queue-reorder';
import { extractDroppedFiles } from '../../../../../core/catalog/import-files';
import { UPLOAD_TASK_PREFIX } from '../../../../../core/catalog/queue-import.service';

@Component({
  selector: 'app-processing-queue-section',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [QueueTrackSummary, QueueItemActions, LucideFolderPlus],
  templateUrl: './processing-queue-section.html',
  styleUrl: './processing-queue-section.scss',
})
export class ProcessingQueueSection {
  readonly items = input.required<QueueItem[]>();
  readonly paused = input(false);
  readonly collapsed = input(false);

  readonly toggleCollapse = output<void>();
  readonly togglePause = output<void>();
  readonly clear = output<void>();
  readonly browseFiles = output<void>();
  readonly browseFolder = output<void>();
  readonly pause = output<QueueItem>();
  readonly resume = output<QueueItem>();
  readonly remove = output<QueueItem>();
  readonly reordered = output<string[]>();
  readonly droppedFiles = output<File[]>();

  protected readonly layout = inject(LayoutService);
  private readonly destroyRef = inject(DestroyRef);

  readonly sectionElement = viewChild<ElementRef<HTMLElement>>('sectionElement');
  readonly trackListElement = viewChild<ElementRef<HTMLElement>>('trackListElement');

  readonly isOver = signal(false);
  readonly selectedTaskIds = signal<ReadonlySet<string>>(new Set());
  readonly marqueeBox = signal<MarqueeBox | null>(null);
  private anchorId: string | null = null;

  /**
   * Active processing/cancelling jobs stay pinned outside the reorderable list.
   * When paused, a job's status becomes 'paused' so it automatically moves back into `queuedItems`.
   */
  readonly activeItems = computed(() =>
    this.items().filter((item) => item.status === 'processing' || item.status === 'cancelling'),
  );

  readonly queuedItems = computed(() =>
    this.items().filter((item) => item.status !== 'processing' && item.status !== 'cancelling'),
  );

  readonly selectedItems = computed(() => {
    const selected = this.selectedTaskIds();
    return this.queuedItems().filter((item) => selected.has(item.task_id));
  });

  readonly canMoveSelectedUp = computed(() => {
    const selected = this.selectedTaskIds();
    const firstIdx = this.queuedItems().findIndex(
      (item) => selected.has(item.task_id) && this.canDragProcessing(item),
    );
    return firstIdx > 0;
  });

  readonly canMoveSelectedDown = computed(() => {
    const selected = this.selectedTaskIds();
    const queued = this.queuedItems();
    let lastIdx = -1;
    for (let i = queued.length - 1; i >= 0; i--) {
      if (selected.has(queued[i].task_id) && this.canDragProcessing(queued[i])) {
        lastIdx = i;
        break;
      }
    }
    return lastIdx >= 0 && lastIdx < queued.length - 1;
  });

  readonly drag = new VerticalQueueDragController<QueueItem>({
    getItems: () => this.queuedItems(),
    getId: (item) => item.task_id,
    canDrag: (item) => this.canDragProcessing(item),
    getMinSlot: () => 0,
    getSelectedIds: () => this.selectedTaskIds(),
    setSelectedIds: (next) => {
      this.selectedTaskIds.set(next);
      if (next.size) {
        this.layout.clearLibrarySelection$.next();
        this.layout.clearQueueSelection$.next();
      }
    },
    getScrollContainer: () => this.sectionElement()?.nativeElement ?? null,
    getListElement: () => this.trackListElement()?.nativeElement ?? null,
    onDragStart: () => {
      this.layout.clearLibrarySelection$.next();
      this.layout.clearQueueSelection$.next();
    },
    onCommit: (orderedQueuedIds) => {
      this.emitCombinedOrder(orderedQueuedIds);
    },
  });

  private readonly marquee = new MarqueeController({
    getBoxHost: () => this.sectionElement()?.nativeElement ?? null,
    getScrollContainer: () => this.sectionElement()?.nativeElement ?? null,
    ignoreSelector: 'li.queue-row, .active-processing-row, button, a, input, .actions',
    getTargets: () => {
      const list = this.trackListElement()?.nativeElement;
      if (!list) return [];
      const selectable = new Set(
        this.queuedItems()
          .filter((i) => this.canSelect(i))
          .map((i) => i.task_id),
      );
      return Array.from(list.querySelectorAll<HTMLElement>('li.queue-row[data-task-id]'))
        .map((element) => ({ id: element.getAttribute('data-task-id')!, element }))
        .filter((t) => selectable.has(t.id));
    },
    getSelection: () => this.selectedTaskIds(),
    setSelection: (next) => this.selectedTaskIds.set(next),
    onMarqueeStart: () => {
      this.layout.clearLibrarySelection$.next();
      this.layout.clearQueueSelection$.next();
    },
    onEmptyClick: () => this.clearSelection(),
    onBoxChange: (box) => this.marqueeBox.set(box),
  });

  readonly remainingIndexMap = computed(() => {
    const dragged = this.drag.draggedIds();
    const map = new Map<string, number>();
    let idx = 0;
    for (const item of this.queuedItems()) {
      if (!dragged.has(item.task_id)) {
        map.set(item.task_id, idx++);
      }
    }
    return map;
  });

  constructor() {
    this.layout.clearProcessingSelection$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.clearSelection());

    this.destroyRef.onDestroy(() => {
      this.marquee.destroy();
      this.drag.destroy();
    });
  }

  isItemSelected(item: QueueItem): boolean {
    return this.selectedTaskIds().has(item.task_id);
  }

  clearSelection(): void {
    this.selectedTaskIds.set(new Set());
    this.anchorId = null;
  }

  canSelect(item: QueueItem): boolean {
    return item.status === 'pending' || item.status === 'paused' || this.isUpload(item);
  }

  canDragProcessing(item: QueueItem): boolean {
    return (item.status === 'pending' || item.status === 'paused') && !this.isUpload(item);
  }

  isUpload(item: QueueItem): boolean {
    return item.task_id.startsWith(UPLOAD_TASK_PREFIX);
  }

  rowShiftPx(item: QueueItem): number {
    return this.drag.shiftPxForIndex(this.remainingIndexMap().get(item.task_id) ?? -1);
  }

  onSectionPointerDown(event: PointerEvent): void {
    this.marquee.handlePointerDown(event);
  }

  handleRowClick(item: QueueItem, event: MouseEvent): void {
    if (this.drag.consumeClickSuppression() || !this.canSelect(item)) return;

    const selectableIds = this.queuedItems()
      .filter((i) => this.canSelect(i))
      .map((i) => i.task_id);
    const result = applyExplorerClick(
      selectableIds,
      item.task_id,
      this.selectedTaskIds(),
      this.anchorId,
      { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey },
      'select-only',
    );
    this.anchorId = result.anchorId;
    this.selectedTaskIds.set(result.selection);

    if (result.selection.size > 0) {
      this.layout.clearLibrarySelection$.next();
      this.layout.clearQueueSelection$.next();
    }
  }

  handleContextMenu(item: QueueItem, event: MouseEvent, actions: QueueItemActions): void {
    if (this.canSelect(item) && !this.selectedTaskIds().has(item.task_id)) {
      this.selectedTaskIds.set(new Set([item.task_id]));
      this.anchorId = item.task_id;
      this.layout.clearLibrarySelection$.next();
      this.layout.clearQueueSelection$.next();
    }
    actions.openAt(event);
  }

  moveItem(queuedIndex: number, direction: 'up' | 'down'): void {
    const targetIndex = direction === 'up' ? queuedIndex - 1 : queuedIndex + 1;
    const queued = [...this.queuedItems()];
    if (targetIndex < 0 || targetIndex >= queued.length) return;
    if (!this.canDragProcessing(queued[queuedIndex]) || !this.canDragProcessing(queued[targetIndex])) {
      return;
    }
    const [moved] = queued.splice(queuedIndex, 1);
    queued.splice(targetIndex, 0, moved);
    this.emitCombinedOrder(queued.map((i) => i.task_id));
  }

  moveSelected(direction: 'up' | 'down'): void {
    const selected = this.selectedTaskIds();
    const queued = [...this.queuedItems()];
    if (direction === 'up') {
      for (let i = 1; i < queued.length; i++) {
        if (
          selected.has(queued[i].task_id) &&
          this.canDragProcessing(queued[i]) &&
          !selected.has(queued[i - 1].task_id) &&
          this.canDragProcessing(queued[i - 1])
        ) {
          [queued[i - 1], queued[i]] = [queued[i], queued[i - 1]];
        }
      }
    } else {
      for (let i = queued.length - 2; i >= 0; i--) {
        if (
          selected.has(queued[i].task_id) &&
          this.canDragProcessing(queued[i]) &&
          !selected.has(queued[i + 1].task_id) &&
          this.canDragProcessing(queued[i + 1])
        ) {
          [queued[i], queued[i + 1]] = [queued[i + 1], queued[i]];
        }
      }
    }
    this.emitCombinedOrder(queued.map((i) => i.task_id));
  }

  pauseSelectedItems(): void {
    for (const item of this.selectedItems()) {
      if (!this.isUpload(item) && (item.status === 'pending' || item.status === 'processing')) {
        this.pause.emit(item);
      }
    }
  }

  resumeSelectedItems(): void {
    for (const item of this.selectedItems()) {
      if (!this.isUpload(item) && item.status === 'paused') this.resume.emit(item);
    }
  }

  removeSelectedItems(): void {
    const selected = this.selectedTaskIds();
    for (const item of this.queuedItems()) {
      if (selected.has(item.task_id)) this.remove.emit(item);
    }
    this.clearSelection();
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;

    if (event.key === 'Escape' && this.selectedTaskIds().size > 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.clearSelection();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      const container = this.sectionElement()?.nativeElement;
      if (container && event.composedPath().includes(container)) {
        event.preventDefault();
        this.selectedTaskIds.set(
          new Set(
            this.queuedItems()
              .filter((i) => this.canSelect(i))
              .map((i) => i.task_id),
          ),
        );
        this.layout.clearLibrarySelection$.next();
        this.layout.clearQueueSelection$.next();
      }
    }
  }

  onDragOver(event: DragEvent): void {
    if (!(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    this.isOver.set(true);
  }

  onDragLeave(event: DragEvent): void {
    const area = event.currentTarget as HTMLElement;
    if (!area.contains(event.relatedTarget as Node | null)) {
      this.isOver.set(false);
    }
  }

  onDropFiles(event: DragEvent): void {
    event.preventDefault();
    this.isOver.set(false);
    void extractDroppedFiles(event.dataTransfer).then((files) => {
      if (files.length) this.droppedFiles.emit(files);
    });
  }

  private emitCombinedOrder(orderedQueuedIds: string[]): void {
    const activeIds = this.activeItems()
      .filter((item) => !this.isUpload(item))
      .map((item) => item.task_id);
    const queuedIds = orderedQueuedIds.filter((id) => !id.startsWith(UPLOAD_TASK_PREFIX));
    this.reordered.emit([...activeIds, ...queuedIds]);
  }
}