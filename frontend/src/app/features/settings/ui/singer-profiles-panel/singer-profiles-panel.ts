import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  TemplateRef,
  ViewContainerRef,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  LucideCheck,
  LucidePencil,
  LucidePlus,
  LucideSlidersHorizontal,
  LucideTrash2,
  LucideUserPlus,
  LucideX,
} from '@lucide/angular';
import { InfoTip } from '../../../../shared/components/info-tip/info-tip';
import { Select } from '../../../../shared/components/select/select';
import { Tooltip } from '../../../../shared/directives/tooltip';
import {
  PROFILE_COLOR_PRESETS,
  PartySessionService,
  VOCAL_PROFILE_PRESETS,
  createProfileFromPreset,
} from '../../../../shared/services/party-session.service';
import type {
  ProfileVoiceType,
  UserProfile,
} from '../../../../shared/services/party-session.service';
import { VocalRangeModal } from '../vocal-range-modal/vocal-range-modal';

const PROFILE_VOICE_TYPES: ProfileVoiceType[] = [
  ...VOCAL_PROFILE_PRESETS.map((preset) => preset.voiceType),
  'Uncalibrated',
];

function initials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => word[0].toUpperCase())
      .join('') || '?'
  );
}

@Component({
  selector: 'app-singer-profiles-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    InfoTip,
    Select,
    Tooltip,
    VocalRangeModal,
    LucideCheck,
    LucidePencil,
    LucidePlus,
    LucideSlidersHorizontal,
    LucideTrash2,
    LucideUserPlus,
    LucideX,
  ],
  templateUrl: './singer-profiles-panel.html',
  styleUrl: './singer-profiles-panel.scss',
})
export class SingerProfilesPanel implements OnDestroy {
  readonly microphoneDeviceId = input('');
  readonly party = inject(PartySessionService);

  private readonly overlay = inject(Overlay);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly calibrationTpl = viewChild.required<TemplateRef<unknown>>('calibrationTpl');
  private overlayRef: OverlayRef | null = null;

  readonly guests = computed(() => this.party.roster().filter((profile) => profile.isGuest));
  readonly voiceTypeOptions = PROFILE_VOICE_TYPES.map((vt) => ({ value: vt, label: vt }));
  readonly colorPresets = PROFILE_COLOR_PRESETS;

  readonly editingProfileId = signal<string | null>(null);
  readonly editName = signal('');
  readonly editColor = signal('#4a8f8c');
  readonly editAvatar = signal<string | null>(null);
  readonly editVoiceType = signal<ProfileVoiceType>('Uncalibrated');
  readonly pendingDeleteId = signal<string | null>(null);
  readonly modalOpen = signal(false);
  readonly modalProfile = signal<UserProfile | null>(null);
  readonly error = signal('');

  constructor() {
    effect(() => {
      if (this.modalOpen()) {
        if (this.overlayRef) return;
        this.overlayRef = this.overlay.create({
          panelClass: 'kanta-calibration-pane',
          positionStrategy: this.overlay.position().global(),
          scrollStrategy: this.overlay.scrollStrategies.block(),
        });
        this.overlayRef.attach(new TemplatePortal(this.calibrationTpl(), this.viewContainer));
      } else {
        this.overlayRef?.dispose();
        this.overlayRef = null;
      }
    });
  }

  ngOnDestroy(): void {
    this.overlayRef?.dispose();
    this.overlayRef = null;
  }

  startAdding(): void {
    this.error.set('');
    this.modalProfile.set(null);
    this.modalOpen.set(true);
  }

  startRecalibrating(profile: UserProfile): void {
    this.error.set('');
    this.modalProfile.set(profile);
    this.modalOpen.set(true);
  }

  onCalibrationSaved(profile: UserProfile): void {
    if (!this.modalProfile()) {
      try {
        this.party.saveProfile({ ...profile, isGuest: false });
      } catch (err: unknown) {
        this.error.set(err instanceof Error ? err.message : 'Could not save new singer.');
      }
    }
  }

  startEditing(profile: UserProfile): void {
    this.error.set('');
    this.pendingDeleteId.set(null);
    this.editingProfileId.set(profile.id);
    this.editName.set(profile.name);
    this.editColor.set(profile.accentColor);
    this.editAvatar.set(profile.avatar);
    this.editVoiceType.set(profile.voiceType);
  }

  setVoiceType(value: string): void {
    if (PROFILE_VOICE_TYPES.includes(value as ProfileVoiceType)) {
      this.editVoiceType.set(value as ProfileVoiceType);
    }
  }

  saveEdit(): void {
    const profileId = this.editingProfileId();
    const profile = this.party.savedProfiles().find((item) => item.id === profileId);
    const name = this.editName().trim();
    if (!profile || !name) {
      this.error.set('Enter a display name.');
      return;
    }
    try {
      const base =
        this.editVoiceType() === profile.voiceType
          ? profile
          : createProfileFromPreset(this.editVoiceType(), name, profile.id);
      this.party.saveProfile({
        ...base,
        id: profile.id,
        name,
        initials: initials(name),
        avatar: this.editAvatar(),
        accentColor: this.editColor(),
        isGuest: false,
      });
      this.editingProfileId.set(null);
      this.error.set('');
    } catch (error: unknown) {
      this.error.set(error instanceof Error ? error.message : 'Could not save singer.');
    }
  }

  selectEditColor(color: string): void {
    this.editColor.set(color);
  }

  clearEditPhoto(): void {
    this.editAvatar.set(null);
  }

  async chooseEditPhoto(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/') || file.size > 2_000_000) {
      this.error.set('Image must be under 2 MB.');
      inputEl.value = '';
      return;
    }
    try {
      this.editAvatar.set(
        await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.addEventListener(
            'load',
            () =>
              typeof reader.result === 'string'
                ? resolve(reader.result)
                : reject(new Error('Could not decode photo.')),
            { once: true },
          );
          reader.addEventListener(
            'error',
            () => reject(reader.error ?? new Error('Could not read photo.')),
            { once: true },
          );
          reader.readAsDataURL(file);
        }),
      );
      this.error.set('');
    } catch (error: unknown) {
      this.error.set(error instanceof Error ? error.message : 'Could not load photo.');
    }
    inputEl.value = '';
  }

  requestDelete(profileId: string): void {
    this.pendingDeleteId.set(profileId);
  }

  deleteProfile(profileId: string): void {
    this.party.deleteSavedProfile(profileId);
    this.pendingDeleteId.set(null);
    this.editingProfileId.set(null);
  }

  saveGuest(profileId: string): void {
    try {
      this.party.promoteGuest(profileId);
      this.error.set('');
    } catch (error: unknown) {
      this.error.set(error instanceof Error ? error.message : 'Could not promote guest.');
    }
  }

  clearGuests(): void {
    this.party.clearGuests();
  }

  closeModal(): void {
    this.modalOpen.set(false);
    this.modalProfile.set(null);
  }

  profileRange(profile: UserProfile): string {
    return profile.minNote && profile.maxNote
      ? `${profile.minNote}–${profile.maxNote}`
      : 'Not calibrated';
  }
}