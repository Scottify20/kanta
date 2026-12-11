import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import {
  LucideCheck,
  LucideCircleAlert,
  LucideCircleCheck,
  LucideDisc3,
  LucideHeadphones,
  LucideInfo,
  LucideLanguages,
  LucideListMusic,
  LucideListPlus,
  LucideMic,
  LucideMicOff,
  LucideMusic,
  LucideRefreshCw,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideTrash2,
  LucideUserMinus,
  LucideUserPlus,
  LucideUsers,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';

import { Tooltip } from '../../directives/tooltip.directive';
import { Toast, ToastAction, ToastIconName, ToastService } from '../../../core/shell/toast.service';
import { sizedImageUrl } from '../../util/image-url';

@Component({
  selector: 'app-toast-host',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.is-bottom]': "toastService.position() === 'bottom'",
  },
  imports: [
    Tooltip,
    LucideCheck,
    LucideCircleAlert,
    LucideCircleCheck,
    LucideDisc3,
    LucideHeadphones,
    LucideInfo,
    LucideLanguages,
    LucideListMusic,
    LucideListPlus,
    LucideMic,
    LucideMicOff,
    LucideMusic,
    LucideRefreshCw,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideTrash2,
    LucideUserMinus,
    LucideUserPlus,
    LucideUsers,
    LucideVolumeX,
    LucideX,
  ],
  templateUrl: './toast-host.html',
  styleUrl: './toast-host.scss',
})
export class ToastHost {
  readonly toastService = inject(ToastService);
  private readonly failedImages = signal(new Set<string>());

  visibleCovers(toast: Toast): string[] {
    const raw = toast.covers;
    if (!raw?.length) return [];
    const failed = this.failedImages();
    return raw.filter((c) => !failed.has(c));
  }

  hasFailedAvatar(url: string | null | undefined): boolean {
    return Boolean(url && this.failedImages().has(url));
  }

  onImageError(url: string | null | undefined): void {
    const clean = (url || '').trim();
    if (!clean) return;
    this.failedImages.update((prev) => {
      if (prev.has(clean)) return prev;
      const next = new Set(prev);
      next.add(clean);
      return next;
    });
  }

  resolvedIcon(toast: Toast): ToastIconName {
    if (toast.icon) return toast.icon;
    if (toast.kind === 'success') return 'check';
    if (toast.kind === 'error' || toast.kind === 'warning') return 'alert';
    return 'info';
  }

  islandAccent(toast: Toast): string {
    if (toast.accentColor) return toast.accentColor;
    if (toast.avatar?.accentColor) return toast.avatar.accentColor;
    switch (toast.kind) {
      case 'success':
        return '#71cfa9';
      case 'error':
        return '#f27272';
      case 'warning':
        return '#f5c26b';
      default:
        return '#7cc4ff';
    }
  }

  thumbUrl(url: string | null | undefined): string | null {
    return sizedImageUrl(url, 128);
  }

  isInlineAction(toast: Toast): boolean {
    return Boolean(toast.actions?.length === 1 && !toast.detail && toast.actions[0].label.length <= 12);
  }

  onActionClick(toast: Toast, action: ToastAction, event: MouseEvent): void {
    event.stopPropagation();
    action.onClick();
    if (action.dismissOnClick) {
      this.toastService.dismiss(toast.id, false);
    }
  }
}