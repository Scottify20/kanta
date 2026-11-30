import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  NgZone,
  computed,
  effect,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { LucideCamera, LucideMic, LucidePlus, LucideUserPlus, LucideX } from '@lucide/angular';

import { ColorPicker } from '../../../../../shared/components/color-picker/color-picker';
import { Dropdown } from '../../../../../shared/components/dropdown/dropdown';
import { PopupPanel } from '../../../../../shared/components/popup-panel/popup-panel';
import { Tooltip } from '../../../../../shared/directives/tooltip';
import {
  PROFILE_COLOR_PRESETS,
  PartySessionService,
  ProfileVoiceType,
  UserProfile,
} from '../../../../../shared/services/party-session.service';
import { PopupStateService } from '../../../../../shared/services/popup-state.service';
import { ToastService } from '../../../../../shared/services/toast.service';
import {
  CalibratedRange,
  VOICE_DROPDOWN_OPTIONS,
  computeInitials,
  readAvatarImageFile,
  singerInitial,
  voicePresetRange,
} from '../party-singer-form.util';

@Component({
  selector: 'app-party-add-singer',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PopupPanel,
    Dropdown,
    ColorPicker,
    Tooltip,
    LucideUserPlus,
    LucideCamera,
    LucideMic,
    LucidePlus,
    LucideX,
  ],
  templateUrl: './party-add-singer.html',
  styleUrl: './party-add-singer.scss',
})
export class PartyAddSinger {
  readonly calibrateRequested = output<UserProfile>();

  protected readonly party = inject(PartySessionService);
  private readonly popups = inject(PopupStateService);
  private readonly toast = inject(ToastService);
  private readonly ngZone = inject(NgZone);
  private readonly scrollHost = viewChild<ElementRef<HTMLElement>>('scrollHost');

  readonly guestName = signal('');
  readonly guestColor = signal('#4a8f8c');
  readonly guestVoice = signal<ProfileVoiceType>('Uncalibrated');
  readonly guestAvatar = signal<string | null>(null);
  readonly guestColorPresets = PROFILE_COLOR_PRESETS;
  readonly guestCalibratedRange = signal<CalibratedRange | null>(null);
  readonly voiceDropdownOptions = VOICE_DROPDOWN_OPTIONS;
  readonly singerInitial = singerInitial;
  readonly headerStuck = signal(false);
  readonly footerStuck = signal(false);

  readonly guestInitials = computed(() => computeInitials(this.guestName(), 'G'));

  readonly canAddGuest = computed(
    () => this.guestName().trim().length > 0 && this.guestColor().trim().length > 0,
  );

  readonly savedProfilesNotInRoom = computed(() => {
    const inRoom = new Set(this.party.roster().map((p) => p.id));
    return this.party.savedProfiles().filter((p) => !inRoom.has(p.id));
  });

  constructor() {
    effect((onCleanup) => {
      this.savedProfilesNotInRoom();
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

  addSavedProfile(profileId: string): void {
    try {
      this.party.addSavedProfile(profileId);
    } catch {
      this.toast.error('Could not add singer to the session.');
    }
  }

  addGuest(): void {
    if (!this.canAddGuest()) return;
    try {
      this.party.quickAddGuest(
        this.guestName().trim(),
        this.guestVoice(),
        this.guestColor(),
        this.guestAvatar(),
        this.guestCalibratedRange(),
      );
      this.guestName.set('');
      this.guestVoice.set('Uncalibrated');
      this.guestAvatar.set(null);
      this.guestCalibratedRange.set(null);
      this.popups.close('player', 'party-roster-add');
    } catch {
      this.toast.error('Could not add guest.');
    }
  }

  updateGuestName(event: Event): void {
    this.guestName.set((event.target as HTMLInputElement).value);
  }

  selectGuestColor(color: string): void {
    this.guestColor.set(color);
  }

  setGuestVoice(voice: ProfileVoiceType): void {
    this.guestVoice.set(voice);
    this.guestCalibratedRange.set(voicePresetRange(voice));
  }

  removeGuestPhoto(inputEl: HTMLInputElement): void {
    this.guestAvatar.set(null);
    inputEl.value = '';
  }

  async chooseGuestPhoto(event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const { dataUrl, error } = await readAvatarImageFile(file);
    if (error) {
      this.toast.error(error);
      return;
    }
    if (dataUrl) this.guestAvatar.set(dataUrl);
  }

  openCalibration(): void {
    const draft: UserProfile = {
      id: 'draft-guest',
      name: this.guestName().trim() || 'Guest',
      avatar: this.guestAvatar(),
      initials: computeInitials(this.guestName(), 'G'),
      accentColor: this.guestColor(),
      voiceType: this.guestVoice(),
      minHz: null,
      maxHz: null,
      minNote: null,
      maxNote: null,
      tessituraMinHz: null,
      tessituraMaxHz: null,
      isGuest: true,
    };
    this.calibrateRequested.emit(draft);
  }

  applyCalibration(calibrated: UserProfile): void {
    this.guestVoice.set(calibrated.voiceType);
    this.guestCalibratedRange.set({
      minHz: calibrated.minHz,
      maxHz: calibrated.maxHz,
      minNote: calibrated.minNote,
      maxNote: calibrated.maxNote,
      tessituraMinHz: calibrated.tessituraMinHz,
      tessituraMaxHz: calibrated.tessituraMaxHz,
    });
  }

  private updateStickyState(el: HTMLElement): void {
    const canScroll = el.scrollHeight - el.clientHeight > 2;
    const topStuck = canScroll && el.scrollTop > 2;
    const bottomStuck = canScroll && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    if (this.headerStuck() !== topStuck) this.headerStuck.set(topStuck);
    if (this.footerStuck() !== bottomStuck) this.footerStuck.set(bottomStuck);
  }
}