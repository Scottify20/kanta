import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import { Injectable, inject, signal } from '@angular/core';

import { PopupStateService } from '../../../core/shell/popup-state.service';
import { MicCalibrationModal } from './mic-calibration-modal';

@Injectable({ providedIn: 'root' })
export class MicCalibrationModalService {
  private readonly overlay = inject(Overlay);
  private readonly popups = inject(PopupStateService);
  private overlayRef: OverlayRef | null = null;

  readonly isOpen = signal(false);

  open(autoStart = false): void {
    this.popups.closeAll();
    if (this.overlayRef) return;

    this.isOpen.set(true);
    const ref = this.overlay.create({
      positionStrategy: this.overlay.position().global().centerHorizontally().centerVertically(),
      scrollStrategy: this.overlay.scrollStrategies.block(),
      panelClass: 'kanta-mic-cal-pane',
    });
    this.overlayRef = ref;
    const compRef = ref.attach(new ComponentPortal(MicCalibrationModal));
    compRef.instance.initialize(autoStart, () => this.close());
  }

  close(): void {
    if (!this.overlayRef) return;
    this.overlayRef.dispose();
    this.overlayRef = null;
    this.isOpen.set(false);
  }
}
