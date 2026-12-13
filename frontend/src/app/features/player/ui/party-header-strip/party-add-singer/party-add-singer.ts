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
  untracked,
  viewChild,
} from '@angular/core';
import { LucideCamera, LucideMic, LucidePlus, LucideUserPlus, LucideX } from '@lucide/angular';

import { ColorPicker } from '../../../../../shared/ui/color-picker/color-picker';
import { Dropdown } from '../../../../../shared/ui/dropdown/dropdown';
import { PopupPanel } from '../../../../../shared/ui/popup-panel/popup-panel';
import { Tooltip } from '../../../../../shared/directives/tooltip.directive';
import {
  PROFILE_COLOR_PRESETS,
  PartySessionService,
  ProfileVoiceType,
  UserProfile,
  VocalCharacter,
} from '../../../../../core/party/party-session.service';
import { PopupStateService } from '../../../../../core/shell/popup-state.service';
import { ToastService } from '../../../../../core/shell/toast.service';
import {
  CalibratedRange,
  VOICE_DROPDOWN_OPTIONS,
  computeInitials,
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
  readonly guestColor = signal<string>(this.pickNextUnusedColor());
  readonly guestVoice = signal<ProfileVoiceType>('Uncalibrated');
  readonly guestVoiceCharacter = signal<VocalCharacter>('auto');
  readonly guestAvatar = signal<string | null>(null);
  readonly guestColorPresets = PROFILE_COLOR_PRESETS;
  readonly guestCalibratedRange = signal<CalibratedRange | null>(null);
  readonly voiceDropdownOptions = VOICE_DROPDOWN_OPTIONS;
  readonly voiceCharacterOptions = VOICE_CHARACTER_OPTIONS;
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

      const syncOutside = (): void => {
        const canScroll = el.scrollHeight - el.clientHeight > 2;
        const topStuck = canScroll && el.scrollTop > 2;
        const bottomStuck = canScroll && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
        if (
          topStuck === untracked(() => this.headerStuck()) &&
          bottomStuck === untracked(() => this.footerStuck())
        ) {
          return;
        }
        this.ngZone.run(() => {
          this.headerStuck.set(topStuck);
          this.footerStuck.set(bottomStuck);
        });
      };

      let observer: ResizeObserver | null = null;
      let frame: number | null = null;
      const scheduleSync = (): void => {
        if (frame !== null) return;
        frame = requestAnimationFrame(() => {
          frame = null;
          if (el.isConnected) syncOutside();
        });
      };
      this.ngZone.runOutsideAngular(() => {
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(scheduleSync);
          observer.observe(el);
          for (const child of Array.from(el.children)) {
            observer.observe(child);
          }
        }
        scheduleSync();
      });

      onCleanup(() => {
        if (frame !== null) cancelAnimationFrame(frame);
        observer?.disconnect();
      });
    });
  }

  onScroll(event: Event): void {
    this.updateStickyState(event.currentTarget as HTMLElement);
  }

  addSavedProfile(profileId: string): void {
    try {
      const added = this.party.addSavedProfile(profileId);
      this.toast.notify({
        slotKey: `singer:${added.id}`,
        category: 'remote',
        kind: 'success',
        compact: true,
        message: `${added.name} joined`,
        avatar: {
          name: added.name,
          initials: singerInitial(added),
          imageUrl: added.avatar,
          accentColor: added.accentColor,
          badge: 'added',
        },
        durationMs: 2600,
      });
    } catch {
      this.toast.error('Could not add singer to the session.');
    }
  }

  addGuest(): void {
    if (!this.canAddGuest()) return;
    try {
      const guest = this.party.quickAddGuest(
        this.guestName().trim(),
        this.guestVoice(),
        this.guestColor(),
        this.guestAvatar(),
        this.guestCalibratedRange(),
        this.guestVoiceCharacter(),
      );
      this.guestName.set('');
      this.guestVoice.set('Uncalibrated');
      this.guestVoiceCharacter.set('auto');
      this.guestAvatar.set(null);
      this.guestCalibratedRange.set(null);
      this.guestColor.set(this.pickNextUnusedColor());
      this.popups.close('player', 'party-roster-add');
      this.toast.notify({
        slotKey: `singer:${guest.id}`,
        category: 'remote',
        kind: 'success',
        compact: true,
        message: `${guest.name} joined`,
        avatar: {
          name: guest.name,
          initials: singerInitial(guest),
          imageUrl: guest.avatar,
          accentColor: guest.accentColor,
          badge: 'added',
        },
        durationMs: 2600,
      });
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

  setGuestVoiceCharacter(character: VocalCharacter): void {
    this.guestVoiceCharacter.set(character);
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
      voiceCharacter: this.guestVoiceCharacter(),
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

  private pickNextUnusedColor(): string {
    const used = new Set(this.party.roster().map((p) => p.accentColor.toLowerCase()));
    return (
      PROFILE_COLOR_PRESETS.find((c) => !used.has(c.toLowerCase())) ??
      PROFILE_COLOR_PRESETS[this.party.roster().length % PROFILE_COLOR_PRESETS.length]
    );
  }

  private updateStickyState(el: HTMLElement): void {
    const canScroll = el.scrollHeight - el.clientHeight > 2;
    const topStuck = canScroll && el.scrollTop > 2;
    const bottomStuck = canScroll && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    if (this.headerStuck() !== topStuck) this.headerStuck.set(topStuck);
    if (this.footerStuck() !== bottomStuck) this.footerStuck.set(bottomStuck);
  }
}