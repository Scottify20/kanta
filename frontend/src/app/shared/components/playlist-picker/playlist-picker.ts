import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  Injector,
  ViewEncapsulation,
  afterNextRender,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { LucideListMusic, LucidePlus } from '@lucide/angular';

import { Playlist } from '../../services/playlists.service';

const PICKER_FOCUSABLE =
  'input:not(:disabled), button:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** "New playlist" field plus a scrollable list of existing playlists; used inside popup & flyout menus. */
@Component({
  selector: 'app-playlist-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideListMusic, LucidePlus],
  templateUrl: './playlist-picker.html',
  styleUrl: './playlist-picker.scss',
  encapsulation: ViewEncapsulation.None,
})
export class PlaylistPicker {
  readonly playlists = input<Playlist[]>([]);
  readonly pick = output<string>();
  readonly create = output<string>();
  readonly name = signal('');

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly nameInput = viewChild<ElementRef<HTMLInputElement>>('nameInput');

  constructor() {
    // Only auto-focus when opened via keyboard from a submenu trigger; never hijack mouse hover.
    afterNextRender(
      () => {
        const active = document.activeElement as HTMLElement | null;
        if (active?.matches('.submenu:focus-visible')) {
          this.nameInput()?.nativeElement.focus({ preventScroll: true });
        }
      },
      { injector: this.injector },
    );
  }

  submit(event: Event): void {
    event.preventDefault();
    const name = this.name().trim();
    if (!name) return;
    this.create.emit(name);
    this.name.set('');
  }

  onInputKeydown(event: KeyboardEvent): void {
    // Allow Escape and Tab to bubble so parent popups / flyouts / picker trap handle them.
    if (event.key === 'Escape' || event.key === 'Tab') return;

    if (event.key === 'ArrowDown') {
      const firstPlaylist = this.getPlaylistButtons()[0];
      if (firstPlaylist) {
        event.preventDefault();
        event.stopPropagation();
        firstPlaylist.focus({ preventScroll: true });
        firstPlaylist.scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    // Keep text-editing keys (including ArrowLeft/ArrowRight) inside the input so they don't dismiss flyouts.
    event.stopPropagation();
  }

  @HostListener('keydown', ['$event'])
  onPickerKeydown(event: KeyboardEvent): void {
    const active = document.activeElement as HTMLElement | null;
    const inInput = active instanceof HTMLInputElement;

    if (event.key === 'Tab') {
      const inFlyout = Boolean(this.host.nativeElement.closest('.submenu-flyout'));
      if (!inFlyout) return;

      const focusables = this.getFocusableElements();
      if (!focusables.length) return;
      event.preventDefault();
      event.stopPropagation();

      const idx = active ? focusables.indexOf(active) : -1;
      const nextIdx =
        idx === -1
          ? event.shiftKey
            ? focusables.length - 1
            : 0
          : (idx + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
      const target = focusables[nextIdx];
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
      return;
    }

    if (inInput) return;

    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      const items = this.getPlaylistButtons();
      if (!items.length) return;
      event.preventDefault();
      event.stopPropagation();

      const idx = active ? items.indexOf(active as HTMLButtonElement) : -1;
      if (event.key === 'ArrowUp' && idx === 0) {
        this.nameInput()?.nativeElement.focus({ preventScroll: true });
        return;
      }

      let target: HTMLButtonElement;
      if (event.key === 'Home') {
        target = items[0];
      } else if (event.key === 'End') {
        target = items[items.length - 1];
      } else if (event.key === 'ArrowDown') {
        target = items[idx === -1 ? 0 : (idx + 1) % items.length];
      } else {
        target = items[idx === -1 ? items.length - 1 : (idx - 1 + items.length) % items.length];
      }
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  private getFocusableElements(): HTMLElement[] {
    return Array.from(
      this.host.nativeElement.querySelectorAll<HTMLElement>(PICKER_FOCUSABLE),
    ).filter((el) => el.getClientRects().length > 0);
  }

  private getPlaylistButtons(): HTMLButtonElement[] {
    return Array.from(
      this.host.nativeElement.querySelectorAll<HTMLButtonElement>(
        '.playlist-picker-list button:not(:disabled)',
      ),
    ).filter((el) => el.getClientRects().length > 0);
  }
}