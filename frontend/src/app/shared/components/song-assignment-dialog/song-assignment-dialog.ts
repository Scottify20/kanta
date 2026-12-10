import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  LucideCheck,
  LucideChevronDown,
  LucideChevronRight,
  LucideCircleAlert,
  LucideMusic,
} from '@lucide/angular';

import { songCover } from '../../services/library.service';
import {
  PartySessionService,
  QueueSingerAssignment,
  SoloFitStatus,
  UserProfile,
  describeDuetParts,
  formatSemitoneShift,
  recommendDuetKey,
  recommendSoloKey,
} from '../../services/party-session.service';
import { SongManifest } from '../../services/songs.service';
import { rangeForDuetPart } from '../../services/vocal-fit';
import { sizedImageUrl } from '../../util/image-url';

export type AssignmentDialogMode = 'add' | 'edit';

export interface SingerFitBadge {
  status: SoloFitStatus;
  label: string;
  semitones: number;
}

const DIALOG_FOCUSABLE =
  'button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex="-1"])';

const PITCH_CLASSES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const PITCH_INDEX: Record<string, number> = {
  C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3,
  E: 4, Fb: 4, 'E#': 5, F: 5, 'F#': 6, Gb: 6, G: 7,
  'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11,
};

function transposeKeyShort(key: string, semitones: number): string {
  const match = /^([A-G](?:#|b)?)(m?)$/i.exec(key.trim());
  if (!match) return key;
  const pitch = PITCH_INDEX[match[1][0].toUpperCase() + match[1].slice(1)];
  if (pitch === undefined) return key;
  return `${PITCH_CLASSES[(((pitch + semitones) % 12) + 12) % 12]}${match[2]}`;
}

@Component({
  selector: 'app-song-assignment-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideCheck, LucideChevronDown, LucideChevronRight, LucideCircleAlert, LucideMusic],
  templateUrl: './song-assignment-dialog.html',
  styleUrl: './song-assignment-dialog.scss',
})
export class SongAssignmentDialog {
  readonly song = input.required<SongManifest>();
  readonly isDuet = input(false);
  readonly initialAssignment = input.required<QueueSingerAssignment>();
  readonly mode = input<AssignmentDialogMode>('add');
  readonly batchIndex = input<number>(1);
  readonly batchTotal = input<number>(1);
  readonly headerMode = input(false);
  readonly highlightedPart = input<'primary' | 'secondary' | null>(null);

  readonly confirmed = output<QueueSingerAssignment>();
  readonly cancelled = output<void>();
  readonly dismissed = output<QueueSingerAssignment>();
  readonly assignmentChange = output<QueueSingerAssignment>();

  protected readonly party = inject(PartySessionService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly cardEl = viewChild<ElementRef<HTMLElement>>('cardEl');

  private readonly previousFocus =
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  readonly primarySingerId = signal<string | null>(null);
  readonly secondarySingerId = signal<string | null>(null);
  readonly prioritySingerId = signal<string | null>(null);
  readonly conflictExpanded = signal(false);
  readonly isClosing = signal(false);
  readonly swapSpinning = signal(false);

  constructor() {
    effect(() => {
      const init = this.initialAssignment();
      if (!init) return;
      this.primarySingerId.set(init.primarySingerId);
      this.secondarySingerId.set(init.secondarySingerId);
      this.prioritySingerId.set(init.prioritySingerId);
      this.conflictExpanded.set(false);
    });

    afterNextRender(
      () => {
        if (this.headerMode()) return;
        this.cardEl()?.nativeElement.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );

    this.destroyRef.onDestroy(() => {
      if (this.headerMode()) return;
      const prev = this.previousFocus;
      if (
        prev?.isConnected &&
        (document.activeElement === document.body ||
          this.host.nativeElement.contains(document.activeElement))
      ) {
        prev.focus({ preventScroll: true });
      }
    });
  }

  readonly isEditMode = computed(() => this.mode() === 'edit');
  readonly coverUrl = computed(() => sizedImageUrl(songCover(this.song()), 160));

  readonly dialogTitle = computed(() => {
    if (this.headerMode()) {
      return this.isDuet() ? 'Duet lineup' : 'Current singer';
    }
    if (this.isEditMode()) {
      return this.isDuet() ? 'Edit duet lineup' : 'Reassign singer';
    }
    return this.isDuet() ? 'Duet lineup' : 'Who’s singing?';
  });

  readonly songMetaChips = computed<string[]>(() => {
    const s = this.song();
    const chips: string[] = [];
    if (s.vocal_min_note && s.vocal_max_note) {
      chips.push(`${s.vocal_min_note}–${s.vocal_max_note}`);
    }
    if (s.musical_key) {
      chips.push(`Key ${s.musical_key}`);
    }
    return chips;
  });

  readonly duetParts = computed(() => describeDuetParts(this.song()));

  readonly currentAssignment = computed<QueueSingerAssignment>(() => ({
    primarySingerId: this.primarySingerId(),
    secondarySingerId: this.secondarySingerId(),
    prioritySingerId: this.prioritySingerId(),
  }));

  readonly primarySinger = computed(
    () => this.party.roster().find((s) => s.id === this.primarySingerId()) ?? null,
  );
  readonly secondarySinger = computed(
    () => this.party.roster().find((s) => s.id === this.secondarySingerId()) ?? null,
  );

  readonly batchRemaining = computed(() => Math.max(0, this.batchTotal() - this.batchIndex()));

  /** Pre-computed per-singer vocal fit badges for Part 1 (or Solo). */
  readonly primaryFitById = computed(() => {
    const s = this.song();
    const range = this.isDuet() ? rangeForDuetPart({ ...s, is_duet: true }, 'v1') : s;
    const map = new Map<string, SingerFitBadge>();
    for (const singer of this.party.roster()) {
      const badge = this.buildFitBadge(range, singer);
      if (badge) map.set(singer.id, badge);
    }
    return map;
  });

  /** Pre-computed per-singer vocal fit badges for Duet Part 2. */
  readonly secondaryFitById = computed(() => {
    const map = new Map<string, SingerFitBadge>();
    if (!this.isDuet()) return map;
    const s = this.song();
    const range = rangeForDuetPart({ ...s, is_duet: true }, 'v2');
    for (const singer of this.party.roster()) {
      const badge = this.buildFitBadge(range, singer);
      if (badge) map.set(singer.id, badge);
    }
    return map;
  });

  /** Live key/fit preview for solo selections (and non-conflict duets). */
  readonly keyFitPreview = computed<{
    tone: 'natural' | 'adjusted' | 'reach';
    headline: string;
    detail: string;
  } | null>(() => {
    const s = this.song();
    const s1 = this.primarySinger();
    const s2 = this.secondarySinger();

    if (this.isDuet() && s1 && s2) {
      const duet = this.duetAnalysis();
      if (!duet || duet.conflict) return null;
      const tone: 'natural' | 'adjusted' | 'reach' =
        Math.abs(duet.compromise) > 3
          ? 'reach'
          : duet.compromise === 0
            ? 'natural'
            : 'adjusted';
      const keyNote = this.keyShiftNote(s.musical_key, duet.compromise);
      return {
        tone,
        headline: duet.compromise === 0 ? 'Natural duet fit' : `Duet key ${formatSemitoneShift(duet.compromise)}`,
        detail: keyNote ?? (this.party.autoAdjustKey() ? 'Auto-matched for both voices' : 'Auto-key off'),
      };
    }

    const soloSinger = s1 ?? (this.isDuet() ? s2 : null);
    if (!soloSinger) return null;

    const targetRange =
      this.isDuet() && !s1 && s2 ? rangeForDuetPart({ ...s, is_duet: true }, 'v2') : s;
    const rec = recommendSoloKey(targetRange, soloSinger);
    if (rec.unanalyzed || rec.status === 'uncalibrated') return null;

    const keyNote = this.keyShiftNote(s.musical_key, rec.semitones);
    if (rec.status === 'natural') {
      return {
        tone: 'natural',
        headline: 'Natural fit · Original key',
        detail: keyNote ?? 'Comfortable in original pitch',
      };
    }
    if (rec.status === 'adjusted') {
      return {
        tone: 'adjusted',
        headline: `Auto-key ${formatSemitoneShift(rec.semitones)}`,
        detail: this.party.autoAdjustKey()
          ? (keyNote ?? `Matched to ${soloSinger.name}`)
          : `Suggested · Auto-key off`,
      };
    }
    return {
      tone: 'reach',
      headline: `Stretch · ${formatSemitoneShift(rec.semitones)}`,
      detail: rec.hitsPhysicalLimit
        ? 'Near outer vocal limit'
        : (keyNote ?? 'Wide range shift'),
    };
  });

  /** Uses recommendDuetKey as the single source of truth so all shifts match playback. */
  private readonly duetAnalysis = computed(() => {
    const s = this.song();
    const s1 = this.primarySinger();
    const s2 = this.secondarySinger();
    if (!this.isDuet() || !s || !s1 || !s2) return null;

    const rec = recommendDuetKey({ ...s, is_duet: true }, s1, s2);
    if (!rec || rec.unanalyzed || rec.uncalibrated) return null;

    return {
      shift1: rec.shift1,
      shift2: rec.shift2,
      diff: Math.abs(rec.shift1 - rec.shift2),
      compromise: rec.semitones,
      conflict: rec.conflict,
    };
  });

  readonly hasVocalConflict = computed(() => this.duetAnalysis()?.conflict === true);
  readonly conflictDifference = computed(() => this.duetAnalysis()?.diff ?? 0);

  readonly s1ShiftLabel = computed(() => formatSemitoneShift(this.duetAnalysis()?.shift1 ?? 0));
  readonly s2ShiftLabel = computed(() => formatSemitoneShift(this.duetAnalysis()?.shift2 ?? 0));
  readonly compromiseShiftLabel = computed(() =>
    formatSemitoneShift(this.duetAnalysis()?.compromise ?? 0),
  );

  readonly activeConflictSummary = computed(() => {
    const prio = this.prioritySingerId();
    if (prio === 'original') return 'Original · 0 st';
    if (prio && prio === this.primarySinger()?.id) {
      return `${this.primarySinger()!.name} · ${this.s1ShiftLabel()}`;
    }
    if (prio && prio === this.secondarySinger()?.id) {
      return `${this.secondarySinger()!.name} · ${this.s2ShiftLabel()}`;
    }
    return `Balanced · ${this.compromiseShiftLabel()}`;
  });

  private buildFitBadge(
    range: Pick<SongManifest, 'is_duet' | 'vocal_min_hz' | 'vocal_max_hz'>,
    singer: UserProfile,
  ): SingerFitBadge | null {
    const rec = recommendSoloKey(range, singer);
    if (rec.unanalyzed || rec.status === 'uncalibrated') return null;
    const label =
      rec.status === 'natural'
        ? '0'
        : `${rec.semitones > 0 ? '+' : ''}${rec.semitones}`;
    return { status: rec.status, label, semitones: rec.semitones };
  }

  private keyShiftNote(musicalKey: string | null | undefined, semitones: number): string | null {
    if (!musicalKey) return null;
    if (semitones === 0) return `Key ${musicalKey}`;
    return `${musicalKey} → ${transposeKeyShort(musicalKey, semitones)}`;
  }

  singerInitial(singer: UserProfile | null): string {
    if (!singer) return '?';
    const parts = singer.name.trim().split(/\s+/).filter(Boolean);
    const pick = (s: string) => (s.match(/[\p{L}\p{N}]/u)?.[0] ?? s[0] ?? '').toUpperCase();
    if (parts.length >= 2) return `${pick(parts[0])}${pick(parts[1])}` || singer.initials || '?';
    if (parts.length === 1) return pick(parts[0]) || singer.initials || '?';
    return singer.initials || '?';
  }

  rangeLabel(singer: UserProfile | null): string {
    if (!singer || !singer.minNote || !singer.maxNote) return 'Not calibrated';
    return `${singer.minNote}–${singer.maxNote}`;
  }

  toggleConflictExpanded(): void {
    this.conflictExpanded.update((v) => !v);
  }

  selectSinger(singerId: string | null, part: 'primary' | 'secondary'): void {
    const curPrimary = this.primarySingerId();
    const curSecondary = this.secondarySingerId();

    if (part === 'primary') {
      if (singerId !== null && singerId === curSecondary) {
        this.secondarySingerId.set(curPrimary);
      }
      this.primarySingerId.set(singerId);
    } else {
      if (singerId !== null && singerId === curPrimary) {
        this.primarySingerId.set(curSecondary);
      }
      this.secondarySingerId.set(singerId);
    }
    this.prioritySingerId.set(null);
    this.conflictExpanded.set(false);
    this.assignmentChange.emit(this.currentAssignment());
  }

  swapParts(): void {
    const p = this.primarySingerId();
    const s = this.secondarySingerId();
    if (!p && !s) return;
    this.primarySingerId.set(s);
    this.secondarySingerId.set(p);
    this.prioritySingerId.set(null);
    this.swapSpinning.set(true);
    setTimeout(() => this.swapSpinning.set(false), 260);
    this.assignmentChange.emit(this.currentAssignment());
  }

  prioritizeSinger(singerId: string | null): void {
    this.prioritySingerId.set(singerId);
    this.assignmentChange.emit(this.currentAssignment());
  }

  confirm(): void {
    if (this.isClosing()) return;
    this.isClosing.set(true);
    setTimeout(() => {
      this.confirmed.emit(this.currentAssignment());
    }, 150);
  }

  cancel(): void {
    if (this.headerMode() || this.isClosing()) return;
    this.isClosing.set(true);
    setTimeout(() => {
      this.cancelled.emit();
    }, 150);
  }

  dismiss(): void {
    this.cancel();
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if (this.headerMode() || this.isClosing()) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.cancel();
      return;
    }

    if (event.key === 'Enter' && event.target === this.cardEl()?.nativeElement) {
      event.preventDefault();
      event.stopPropagation();
      this.confirm();
      return;
    }

    if (event.key === 'Tab') {
      const focusables = this.getFocusableElements();
      if (!focusables.length) return;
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
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  private getFocusableElements(): HTMLElement[] {
    return Array.from(
      this.host.nativeElement.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE),
    ).filter((el) => el.getClientRects().length > 0 && !el.closest('[inert]'));
  }
}