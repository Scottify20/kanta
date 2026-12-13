import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { LucideCamera, LucideChevronDown, LucideMic, LucideX } from '@lucide/angular';

import { ColorPicker } from '../../../../../shared/ui/color-picker/color-picker';
import { Dropdown } from '../../../../../shared/ui/dropdown/dropdown';
import { NoteSelector } from '../../../../../shared/ui/note-selector/note-selector';
import { PopupPanel } from '../../../../../shared/ui/popup-panel/popup-panel';
import { Tooltip } from '../../../../../shared/directives/tooltip.directive';
import type { VocalCharacter } from '../../../../../core/party/party-session.models';
import {
  PROFILE_COLOR_PRESETS,
  PartySessionService,
  ProfileVoiceType,
  UserProfile,
  classifyVocalRange,
  midiToNote,
} from '../../../../../core/party/party-session.service';
import { PopupStateService } from '../../../../../core/shell/popup-state.service';
import { ToastService } from '../../../../../core/shell/toast.service';
import {
  VOICE_DROPDOWN_OPTIONS,
  computeInitials,
  hzToMidi,
  midiToHz,
  readAvatarImageFile,
  singerInitial,
  voicePresetRange,
} from '../party-singer-form.util';

const VOICE_CHARACTER_OPTIONS: readonly { value: VocalCharacter; label: string; tip: string }[] = [
  {
    value: 'auto',
    label: 'Auto',
    tip: 'Infer vocal tone automatically from calibrated range & voice type',
  },
  {
    value: 'male',
    label: 'Male',
    tip: 'Warmer, deeper vocal character for lead & backing timbre matching',
  },
  {
    value: 'neutral',
    label: 'Neutral',
    tip: 'Balanced mid vocal character',
  },
  {
    value: 'female',
    label: 'Female',
    tip: 'Brighter, lighter vocal character for lead & backing timbre matching',
  },
];

@Component({
  selector: 'app-party-edit-singer',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    NoteSelector,
    Dropdown,
    ColorPicker,
    Tooltip,
    LucideCamera,
    LucideChevronDown,
    LucideMic,
    LucideX,
  ],
  templateUrl: './party-edit-singer.html',
  styleUrl: './party-edit-singer.scss',
})
export class PartyEditSinger {
  readonly profile = input<UserProfile | null>(null);

  readonly close = output<void>();
  readonly calibrateRequested = output<UserProfile>();

  private readonly party = inject(PartySessionService);
  private readonly popups = inject(PopupStateService);
  private readonly toast = inject(ToastService);
  private readonly ngZone = inject(NgZone);
  private readonly popup = viewChild(PopupPanel);
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');

  readonly editNameDraft = signal('');
  readonly editColorDraft = signal('#4a8f8c');
  readonly editVoiceDraft = signal<ProfileVoiceType>('Uncalibrated');
  readonly editVoiceCharacterDraft = signal<VocalCharacter>('auto');
  readonly editAvatarDraft = signal<string | null>(null);
  readonly editLowMidi = signal<number | null>(null);
  readonly editHighMidi = signal<number | null>(null);
  readonly notesExpanded = signal(false);
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);

  readonly editInitials = computed(() => {
    const p = this.profile();
    return computeInitials(this.editNameDraft(), p ? singerInitial(p) : '?');
  });

  readonly rangeSummary = computed(() => {
    const low = this.editLowMidi();
    const high = this.editHighMidi();
    return low !== null && high !== null && low < high
      ? `${midiToNote(low)}–${midiToNote(high)}`
      : null;
  });

  readonly guestColorPresets = PROFILE_COLOR_PRESETS;
  readonly voiceDropdownOptions = VOICE_DROPDOWN_OPTIONS;
  readonly voiceCharacterOptions = VOICE_CHARACTER_OPTIONS;

  constructor() {
    effect(() => {
      const p = this.profile();
      if (!p) return;
      this.editNameDraft.set(p.name);
      this.editColorDraft.set(p.accentColor);
      this.editVoiceDraft.set(p.voiceType);
      this.editVoiceCharacterDraft.set(p.voiceCharacter ?? 'auto');
      this.editAvatarDraft.set(p.avatar);
      this.notesExpanded.set(false);
      if (p.minHz && p.maxHz) {
        this.editLowMidi.set(hzToMidi(p.minHz));
        this.editHighMidi.set(hzToMidi(p.maxHz));
      } else {
        this.editLowMidi.set(null);
        this.editHighMidi.set(null);
      }
    });

    effect((onCleanup) => {
      this.profile();
      this.notesExpanded();
      const el = this.scrollHost()?.nativeElement;
      if (!el) {
        this.headerStuck.set(false);
        this.footerStuck.set(false);
        return;
      }

      const sync = (): void => {
        if (el.isConnected) this.updateStickyState(el);
      };
      let roFrame: number | null = null;
      const scheduleSync = (): void => {
        if (roFrame !== null) return;
        roFrame = requestAnimationFrame(() => {
          roFrame = null;
          this.ngZone.run(sync);
        });
      };
      const observer =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;

      this.ngZone.runOutsideAngular(() => {
        observer?.observe(el);
        for (const child of Array.from(el.children)) {
          observer?.observe(child);
        }
      });

      const frame = requestAnimationFrame(sync);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        if (roFrame !== null) cancelAnimationFrame(roFrame);
        observer?.disconnect();
      });
    });
  }

  onScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
  }

  toggleNotes(): void {
    this.notesExpanded.update((open) => !open);
  }

  openAt(event: MouseEvent): void {
    this.popup()?.openAt(event);
  }

  openAnchoredTo(element: HTMLElement): void {
    this.popup()?.openAnchoredTo(element);
  }

  setVoiceDraft(voice: ProfileVoiceType): void {
    this.editVoiceDraft.set(voice);
    const range = voicePresetRange(voice);
    if (range?.minHz && range.maxHz) {
      this.editLowMidi.set(hzToMidi(range.minHz));
      this.editHighMidi.set(hzToMidi(range.maxHz));
    } else {
      this.editLowMidi.set(null);
      this.editHighMidi.set(null);
    }
  }

  setVoiceCharacterDraft(character: VocalCharacter): void {
    this.editVoiceCharacterDraft.set(character);
  }

  removePhoto(inputEl: HTMLInputElement): void {
    this.editAvatarDraft.set(null);
    inputEl.value = '';
  }

  async save(): Promise<void> {
    const p = this.profile();
    const name = this.editNameDraft().trim();
    if (!p || !name) return;

    const low = this.editLowMidi();
    const high = this.editHighMidi();
    let minHz: number | null = null;
    let maxHz: number | null = null;
    let minNote: string | null = null;
    let maxNote: string | null = null;
    let tessituraMinHz: number | null = null;
    let tessituraMaxHz: number | null = null;
    let voiceType = this.editVoiceDraft();

    if (low !== null && high !== null && low < high) {
      minHz = midiToHz(low);
      maxHz = midiToHz(high);
      minNote = midiToNote(low);
      maxNote = midiToNote(high);
      const span = high - low;
      tessituraMinHz = midiToHz(low + span * 0.175);
      tessituraMaxHz = midiToHz(high - span * 0.175);
      voiceType = classifyVocalRange(low, high);
    }

    const updated: UserProfile = {
      ...p,
      name,
      initials: computeInitials(name, '?'),
      accentColor: this.editColorDraft(),
      avatar: this.editAvatarDraft(),
      voiceType,
      voiceCharacter: this.editVoiceCharacterDraft(),
      minHz,
      maxHz,
      minNote,
      maxNote,
      tessituraMinHz,
      tessituraMaxHz,
    };

    try {
      if (p.isGuest) this.party.updateGuestProfile(updated);
      else this.party.saveProfile(updated);
      this.popups.close('player', 'party-singer-edit');
      this.close.emit();
      this.toast.notify({
        slotKey: `singer:${updated.id}`,
        category: 'remote',
        kind: 'success',
        compact: true,
        message: `Updated ${updated.name}`,
        avatar: {
          name: updated.name,
          initials: updated.initials,
          imageUrl: updated.avatar,
          accentColor: updated.accentColor,
          badge: 'saved',
        },
        durationMs: 2800,
      });
    } catch {
      this.toast.error('Could not save profile.');
    }
  }

  async choosePhoto(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    if (!file) return;
    const { dataUrl, error } = await readAvatarImageFile(file);
    if (error) {
      this.toast.error(error);
      return;
    }
    if (dataUrl) this.editAvatarDraft.set(dataUrl);
  }

  openCalibration(): void {
    const p = this.profile();
    if (p) {
      this.calibrateRequested.emit({
        ...p,
        voiceCharacter: this.editVoiceCharacterDraft(),
      });
    }
  }

  applyCalibration(calibrated: UserProfile): void {
    this.editVoiceDraft.set(calibrated.voiceType);
    if (calibrated.minHz && calibrated.maxHz) {
      this.editLowMidi.set(hzToMidi(calibrated.minHz));
      this.editHighMidi.set(hzToMidi(calibrated.maxHz));
    }
  }

  private updateStickyState(el: HTMLElement): void {
    const canScroll = el.scrollHeight - el.clientHeight > 2;
    const topStuck = canScroll && el.scrollTop > 2;
    const bottomStuck = canScroll && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    if (this.headerStuck() !== topStuck) this.headerStuck.set(topStuck);
    if (this.footerStuck() !== bottomStuck) this.footerStuck.set(bottomStuck);
  }
}