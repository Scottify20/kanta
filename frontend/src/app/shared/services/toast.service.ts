import { Injectable, signal } from '@angular/core';

export type ToastKind = 'success' | 'error' | 'info';

export interface ToastAction {
  label: string;
  variant?: 'primary' | 'default' | 'danger';
  onClick: () => void;
}

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  detail?: string;
  loading?: boolean;
  actions?: ToastAction[];
  onDismiss?: () => void;
}

@Injectable({ providedIn: 'root' })
export class ToastService {
  private nextId = 1;
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly toasts = signal<Toast[]>([]);

  show(
    message: string,
    kind: ToastKind = 'info',
    durationMs: number | null = 4500,
    extra?: {
      detail?: string;
      loading?: boolean;
      actions?: ToastAction[];
      onDismiss?: () => void;
    },
  ): number {
    const toast: Toast = { id: this.nextId++, kind, message, ...extra };
    this.toasts.update((list) => [...list.slice(-3), toast]);
    if (durationMs !== null) this.scheduleDismiss(toast.id, durationMs);
    return toast.id;
  }

  update(
    id: number,
    patch: Partial<Omit<Toast, 'id'>>,
    durationMs?: number | null,
  ): void {
    this.toasts.update((list) =>
      list.map((t) => (t.id === id ? { ...t, ...patch } : t)),
    );
    if (durationMs !== undefined) {
      this.clearTimer(id);
      if (durationMs !== null) this.scheduleDismiss(id, durationMs);
    }
  }

  success(message: string, detail?: string): number {
    return this.show(message, 'success', 4500, detail ? { detail } : undefined);
  }

  error(message: string, detail?: string): number {
    return this.show(message, 'error', 8000, detail ? { detail } : undefined);
  }

  dismiss(id: number, notifyCallback = true): void {
    this.clearTimer(id);
    const existing = this.toasts().find((t) => t.id === id);
    this.toasts.update((list) => list.filter((toast) => toast.id !== id));
    if (notifyCallback) existing?.onDismiss?.();
  }

  private scheduleDismiss(id: number, durationMs: number): void {
    this.clearTimer(id);
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        this.dismiss(id);
      }, durationMs),
    );
  }

  private clearTimer(id: number): void {
    const existing = this.timers.get(id);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(id);
    }
  }
}