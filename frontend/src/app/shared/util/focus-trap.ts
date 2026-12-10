export const FOCUSABLE_SELECTOR =
  'button:not(:disabled):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), input:not(:disabled):not([type="hidden"]):not([tabindex="-1"]), select:not(:disabled):not([tabindex="-1"]), textarea:not(:disabled):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

export function getFocusableElements(container: ParentNode | null | undefined): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getClientRects().length > 0 && !el.closest('[inert]'),
  );
}

export function trapTabFocus(
  event: KeyboardEvent,
  container: ParentNode | null | undefined,
  options?: { scrollIntoView?: boolean },
): boolean {
  const focusables = getFocusableElements(container);
  if (!focusables.length) return false;
  event.preventDefault();
  event.stopPropagation();

  const active = document.activeElement as HTMLElement | null;
  const idx = active ? focusables.indexOf(active) : -1;
  const nextIdx =
    idx === -1
      ? event.shiftKey
        ? focusables.length - 1
        : 0
      : (idx + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
  const target = focusables[nextIdx];
  target.focus({ preventScroll: true });
  if (options?.scrollIntoView) {
    target.scrollIntoView({ block: 'nearest' });
  }
  return true;
}
