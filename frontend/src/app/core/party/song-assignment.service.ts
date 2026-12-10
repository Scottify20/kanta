import { inject, Injectable, NgZone } from '@angular/core';
import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';

import { PartySessionService, QueueSingerAssignment } from './party-session.service';
import { SongManifest } from '../api/songs.service';
import { DuetAnalyzerService } from '../playback/duet-analyzer.service';
import { SongAssignmentDialog } from '../../shared/modals/song-assignment-dialog/song-assignment-dialog';

export type AssignmentDialogMode = 'add' | 'edit';

export interface AnchorPoint {
  x: number;
  y: number;
}

export type AssignmentAnchor = HTMLElement | MouseEvent | AnchorPoint | null | undefined;

export interface ResolveAssignmentOptions {
  mode?: AssignmentDialogMode;
  turnAfterSingerId?: string | null;
}

interface InitialAssignmentResolution {
  assignment: QueueSingerAssignment;
  highlightedPart: 'primary' | 'secondary' | null;
}

@Injectable({ providedIn: 'root' })
export class SongAssignmentService {
  private readonly party = inject(PartySessionService);
  private readonly duetAnalyzer = inject(DuetAnalyzerService);
  private readonly overlay = inject(Overlay);
  private readonly ngZone = inject(NgZone);

  /** Snapshots a stable viewport anchor point before async work or multi-song batch loops. */
  captureAnchor(anchor?: AssignmentAnchor): AnchorPoint | null {
    if (!anchor) return null;

    if (anchor instanceof HTMLElement) {
      if (!anchor.isConnected) return null;
      const rect = anchor.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0 ? { x: rect.left, y: rect.top } : null;
    }

    if ('clientX' in anchor) {
      const isDrop =
        anchor.type === 'drop' || (typeof DragEvent !== 'undefined' && anchor instanceof DragEvent);
      if (!isDrop) {
        const target =
          anchor.target instanceof Element
            ? anchor.target.closest<HTMLElement>('[role="menuitem"], button')
            : null;
        if (target && target.isConnected) {
          const rect = target.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0) {
            return { x: rect.left, y: rect.top };
          }
        }
      }
      if (anchor.clientX === 0 && anchor.clientY === 0) return null;
      return { x: anchor.clientX, y: anchor.clientY };
    }

    if (typeof anchor.x === 'number' && typeof anchor.y === 'number') {
      return { x: anchor.x, y: anchor.y };
    }

    return null;
  }

  /**
   * Resolves a singer assignment, returning `null` if the user cancels the dialog
   * (via Cancel button, Escape, or backdrop click) so the caller can abort queueing or keep existing state.
   */
  async resolveAssignmentOrCancel(
    song: SongManifest,
    isDuet: boolean,
    anchor?: AssignmentAnchor,
    batchIndex = 1,
    batchTotal = 1,
    forcePrompt = false,
    customInitial?: QueueSingerAssignment,
    options?: ResolveAssignmentOptions,
  ): Promise<QueueSingerAssignment | null> {
    const capturedPoint = this.captureAnchor(anchor);
    const roster = this.party.roster();

    if (!forcePrompt) {
      if (roster.length === 0) {
        return { primarySingerId: null, secondarySingerId: null, prioritySingerId: null };
      }
      if (roster.length === 1) {
        return { primarySingerId: roster[0].id, secondarySingerId: null, prioritySingerId: null };
      }
    }

    const resolved = await this.buildInitialAssignment(
      song,
      isDuet,
      customInitial,
      options?.turnAfterSingerId,
    );
    const dialogMode: AssignmentDialogMode =
      options?.mode ?? (forcePrompt && customInitial ? 'edit' : 'add');

    return this.showPromptDialog(
      song,
      isDuet,
      resolved.assignment,
      dialogMode,
      resolved.highlightedPart,
      anchor,
      capturedPoint,
      batchIndex,
      batchTotal,
    );
  }

  /** Non-nullable variant that falls back to the initial assignment when cancelled. */
  async resolveAssignment(
    song: SongManifest,
    isDuet: boolean,
    anchor?: AssignmentAnchor,
    batchIndex = 1,
    batchTotal = 1,
    forcePrompt = false,
    customInitial?: QueueSingerAssignment,
    options?: ResolveAssignmentOptions,
  ): Promise<QueueSingerAssignment> {
    const resolved = await this.buildInitialAssignment(
      song,
      isDuet,
      customInitial,
      options?.turnAfterSingerId,
    );
    const result = await this.resolveAssignmentOrCancel(
      song,
      isDuet,
      anchor,
      batchIndex,
      batchTotal,
      forcePrompt,
      resolved.assignment,
      options,
    );
    return result ?? resolved.assignment;
  }

  private async buildInitialAssignment(
    song: SongManifest,
    isDuet: boolean,
    customInitial?: QueueSingerAssignment,
    turnAfterSingerId?: string | null,
  ): Promise<InitialAssignmentResolution> {
    if (customInitial) {
      return { assignment: customInitial, highlightedPart: null };
    }

    const roster = this.party.roster();
    const fitSinger = this.party.singerForFitSorting();
    const validFitSingerId =
      fitSinger && roster.some((s) => s.id === fitSinger.id) ? fitSinger.id : null;
    const nextTurnId = this.party.suggestNextTurnSingerId(turnAfterSingerId);
    const preferredAnchorId = validFitSingerId ?? nextTurnId;

    if (isDuet && roster.length > 0) {
      try {
        const duetMatch = await this.duetAnalyzer.analyzeDuetParts(
          song,
          roster,
          preferredAnchorId,
        );
        return {
          assignment: {
            primarySingerId: duetMatch.part1SingerId,
            secondarySingerId: duetMatch.part2SingerId,
            prioritySingerId: null,
          },
          highlightedPart: duetMatch.matchedByVoice ? duetMatch.anchorPart : null,
        };
      } catch {
        // Fallback to default solo suggestion.
      }
    }

    return {
      assignment: {
        primarySingerId: preferredAnchorId,
        secondarySingerId: null,
        prioritySingerId: null,
      },
      highlightedPart: validFitSingerId ? 'primary' : null,
    };
  }

  private showPromptDialog(
    song: SongManifest,
    isDuet: boolean,
    initial: QueueSingerAssignment,
    mode: AssignmentDialogMode,
    highlightedPart: 'primary' | 'secondary' | null,
    anchor?: AssignmentAnchor,
    capturedPoint?: AnchorPoint | null,
    batchIndex = 1,
    batchTotal = 1,
  ): Promise<QueueSingerAssignment | null> {
    return new Promise((resolve) => {
      let positionStrategy;

      const liveElement = anchor instanceof HTMLElement && anchor.isConnected ? anchor : null;
      const target = liveElement ?? capturedPoint;

      if (target) {
        positionStrategy = this.overlay
          .position()
          .flexibleConnectedTo(target)
          .withFlexibleDimensions(false)
          .withPositions([
            { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'top' },
            { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 4 },
            { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'bottom' },
            { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'top' },
            { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'bottom' },
          ])
          .withPush(true)
          .withViewportMargin(16);
      } else {
        positionStrategy = this.overlay
          .position()
          .global()
          .centerHorizontally()
          .centerVertically();
      }

      let overlayRef: OverlayRef | null = this.overlay.create({
        hasBackdrop: true,
        backdropClass: 'cdk-overlay-transparent-backdrop',
        positionStrategy,
        scrollStrategy: this.overlay.scrollStrategies.reposition(),
      });

      const portal = new ComponentPortal(SongAssignmentDialog);
      const componentRef = overlayRef.attach(portal);

      componentRef.setInput('song', song);
      componentRef.setInput('isDuet', isDuet);
      componentRef.setInput('initialAssignment', initial);
      componentRef.setInput('mode', mode);
      componentRef.setInput('highlightedPart', highlightedPart);
      componentRef.setInput('batchIndex', batchIndex);
      componentRef.setInput('batchTotal', batchTotal);

      let rafId: number | null = null;
      let resizeObserver: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        this.ngZone.runOutsideAngular(() => {
          resizeObserver = new ResizeObserver(() => {
            if (!overlayRef || rafId !== null) return;
            rafId = requestAnimationFrame(() => {
              rafId = null;
              overlayRef?.updatePosition();
            });
          });
          resizeObserver.observe(overlayRef!.overlayElement);
        });
      }

      let settled = false;
      const cleanup = (result: QueueSingerAssignment | null): void => {
        if (settled) return;
        settled = true;
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        resizeObserver?.disconnect();
        resizeObserver = null;
        if (overlayRef) {
          overlayRef.dispose();
          overlayRef = null;
        }
        resolve(result);
      };

      componentRef.instance.confirmed.subscribe((assignment) => cleanup(assignment));
      componentRef.instance.cancelled.subscribe(() => cleanup(null));
      componentRef.instance.dismissed.subscribe(() => cleanup(null));
      overlayRef.backdropClick().subscribe(() => componentRef.instance.cancel());
    });
  }
}