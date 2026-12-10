import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  untracked,
  viewChild,
} from '@angular/core';
import { LucideRotateCcw } from '@lucide/angular';

import { PopupPanel } from '../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../shared/directives/tooltip';
import { AudioPlayerService } from '../../../../shared/services/audio-player.service';
import { PartySessionService } from '../../../../shared/services/party-session.service';
import type { SongManifest } from '../../../../shared/services/songs.service';
import { ToastService } from '../../../../shared/services/toast.service';
import { VocalTimbreService } from '../../../../shared/services/vocal-timbre.service';

const PITCH_CLASSES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const PITCH_INDEX: Record<string, number> = {
  C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3,
  E: 4, Fb: 4, 'E#': 5, F: 5, 'F#': 6, Gb: 6, G: 7,
  'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11,
};

function transposeKey(key: string, semitones: number): string {
  const match = /^([A-G](?:#|b)?)(m?)$/i.exec(key.trim());
  if (!match) return key;
  const pitch = PITCH_INDEX[match[1][0].toUpperCase() + match[1].slice(1)];
  if (pitch === undefined) return key;
  return `${PITCH_CLASSES[((pitch + semitones) % 12 + 12) % 12]}${match[2]}`;
}

function transposeNote(note: string, semitones: number): string {
  const match = /^([A-G](?:#|b)?)(-?\d+)$/i.exec(note.trim());
  if (!match) return note;
  const pitch = PITCH_INDEX[match[1][0].toUpperCase() + match[1].slice(1)];
  if (pitch === undefined) return note;
  const midi = (Number(match[2]) + 1) * 12 + pitch + semitones;
  return `${PITCH_CLASSES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
}

@Component({
  selector: 'app-key-adjustment-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PopupPanel, Tooltip, LucideRotateCcw],
  templateUrl: './key-adjustment-control.html',
  styleUrl: './key-adjustment-control.scss',
})
export class KeyAdjustmentControl {
  readonly audioPlayer = inject(AudioPlayerService);
  readonly partySession = inject(PartySessionService);
  readonly vocalTimbre = inject(VocalTimbreService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly triggerValueEl = viewChild<ElementRef<HTMLElement>>('triggerValueEl');
  private previousSemitones: number | null = null;
  private valueAnim: Animation | null = null;

  readonly quickSteps = [-2, -1, 0, 1, 2];
  readonly song = input<SongManifest | null>(null);

  readonly showTimbreControls = computed(
    () => this.audioPlayer.playbackMode() === 'audio' && this.song()?.is_midi_only !== true,
  );

  readonly hasActiveBackingFormant = computed(
    () =>
      this.audioPlayer.hasBackingVocals() &&
      Math.abs(this.vocalTimbre.backingFormantSemitones()) >= 0.05,
  );

  readonly timbreStatusCaption = computed(() => {
    const base = this.vocalTimbre.statusText();
    if (!this.hasActiveBackingFormant()) return base;
    return `${base} · Backing ${this.vocalTimbre.formattedBacking()}`;
  });

  readonly triggerLabel = computed(() => {
    const st = this.audioPlayer.effectiveSemitones();
    if (st === 0) return '♭/♯';
    return `${st > 0 ? '+' : '−'}${Math.abs(st)}`;
  });

  readonly keyTransition = computed(() => {
    const key = this.song()?.musical_key;
    return key ? `${key} → ${transposeKey(key, this.audioPlayer.effectiveSemitones())}` : null;
  });

  readonly rangeTransition = computed(() => {
    const song = this.song();
    if (!song?.vocal_min_note || !song.vocal_max_note) return null;
    const shift = this.audioPlayer.effectiveSemitones();
    return `${song.vocal_min_note}–${song.vocal_max_note} → ${transposeNote(song.vocal_min_note, shift)}–${transposeNote(song.vocal_max_note, shift)}`;
  });

  constructor() {
    effect(() => {
      const next = this.audioPlayer.effectiveSemitones();
      untracked(() => {
        const prev = this.previousSemitones;
        this.previousSemitones = next;
        if (prev === null || prev === next) return;
        this.animateValueSwap(next > prev ? 1 : -1);
      });
    });

    this.destroyRef.onDestroy(() => {
      this.valueAnim?.cancel();
      this.valueAnim = null;
    });
  }

  updateSemitoneShift(event: Event): void {
    this.handleKeyChange(
      this.audioPlayer.setSemitoneShift(Number((event.target as HTMLInputElement).value)),
    );
  }

  setSemitoneShift(semitones: number): void {
    this.handleKeyChange(this.audioPlayer.setSemitoneShift(semitones));
  }

  updateVocalFormant(event: Event): void {
    this.vocalTimbre.setCustomSemitones(Number((event.target as HTMLInputElement).value));
  }

  resetVocalTimbre(): void {
    this.vocalTimbre.resetToMatch();
  }

  private animateValueSwap(direction: 1 | -1): void {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    const el = this.triggerValueEl()?.nativeElement;
    if (!el || !el.isConnected || el.offsetParent === null) return;

    this.valueAnim?.cancel();
    this.valueAnim = el.animate(
      [
        { opacity: 0, transform: `translate3d(0, ${direction * 7}px, 0) scale(0.86)` },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
      ],
      { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }

  private handleKeyChange(change: Promise<void>): void {
    void change.catch((error: unknown) => {
      console.error('Could not update the playback key:', error);
      this.toast.error('Could not adjust the key.');
    });
  }
}