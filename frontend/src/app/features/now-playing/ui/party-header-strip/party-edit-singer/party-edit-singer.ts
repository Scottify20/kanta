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
import { LucideCamera, LucideMic, LucideX } from '@lucide/angular';

import { ColorPicker } from '../../../../../shared/components/color-picker/color-picker';
import { Dropdown } from '../../../../../shared/components/dropdown/dropdown';
import { NoteSelector } from '../../../../../shared/components/note-selector/note-selector';
import { PopupPanel } from '../../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../../shared/directives/tooltip';
import {
  PROFILE_COLOR_PRESETS,
  PartySessionService,
  ProfileVoiceType,
  UserProfile,
  classifyVocalRange,
  midiToNote,
} from '../../../../../shared/services/party-session.service';
import { PopupStateService } from '../../../../../shared/services/popup-state.service';
import { ToastService } from '../../../../../shared/services/toast.service';
import {
  VOICE_DROPDOWN_OPTIONS,
  computeInitials,
  hzToMidi,
  midiToHz,
  readAvatarImageFile,
  singerInitial,
  voicePresetRange,
} from '../party-singer-form.util';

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
  readonly editAvatarDraft = signal<string | null>(null);
  readonly editLowMidi = signal<number | null>(null);
  readonly editHighMidi = signal<number | null>(null);
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);

  readonly editInitials = computed(() => {
    const p = this.profile();
    return computeInitials(this.editNameDraft(), p ? singerInitial(p) : '?');
  });

  readonly guestColorPresets = PROFILE_COLOR_PRESETS;
  readonly voiceDropdownOptions = VOICE_DROPDOWN_OPTIONS;

  constructor() {
    effect(() => {
      const p = this.profile();
      if (!p) return;
      this.editNameDraft.set(p.name);
      this.editColorDraft.set(p.accentColor);
      this.editVoiceDraft.set(p.voiceType);
      this.editAvatarDraft.set(p.avatar);
      if (p.minNote && p.maxNote) {
        this.editLowMidi.set(p.minHz ? hzToMidi(p.minHz) : 48);
        this.editHighMidi.set(p.maxHz ? hzToMidi(p.maxHz) : 72);
      } else {
        this.editLowMidi.set(48);
        this.editHighMidi.set(72);
      }
    });

    // Keep sticky header/footer shading synced as content scrolls or expands (e.g. color picker).
    effect((onCleanup) => {
      this.profile();
      const el = this.scrollHost()?.nativeElement;
      if (!el) {
        this.headerStuck.set(false);
        this.footerStuck.set(false);
        return;
      }

      const sync = (): void => this.updateStickyState(el);
      const observer =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => this.ngZone.run(sync))
          : null;

      this.ngZone.runOutsideAngular(() => {
        observer?.observe(el);
        for (const child of Array.from(el.children)) {
          observer?.observe(child);
        }
      });

      const frame = requestAnimationFrame(sync);
      onCleanup(() => {
        cancelAnimationFrame(frame);
        observer?.disconnect();
      });
    });
  }

  onScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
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
    }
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
    let minHz: number | null = p.minHz;
    let maxHz: number | null = p.maxHz;
    let minNote: string | null = p.minNote;
    let maxNote: string | null = p.maxNote;
    let tessituraMinHz: number | null = p.tessituraMinHz;
    let tessituraMaxHz: number | null = p.tessituraMaxHz;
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
      this.toast.success('Profile updated.');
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
    if (p) this.calibrateRequested.emit(p);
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