import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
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
  LucideCamera,
  LucideCheck,
  LucideCrown,
  LucideMic,
  LucidePencil,
  LucidePlus,
  LucideSlidersHorizontal,
  LucideTrash2,
  LucideUserPlus,
  LucideX,
} from '@lucide/angular';

import { ColorPicker } from '../../../../shared/ui/color-picker/color-picker';
import { Dropdown, DropdownOption } from '../../../../shared/ui/dropdown/dropdown';
import { InfoTip } from '../../../../shared/ui/info-tip/info-tip';
import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import type { VocalCharacter } from '../../../../core/party/party-session.models';
import {
  PROFILE_COLOR_PRESETS,
  PartySessionService,
  VOCAL_PROFILE_PRESETS,
} from '../../../../core/party/party-session.service';
import type {
  ProfileVoiceType,
  UserProfile,
} from '../../../../core/party/party-session.service';
import { PartyRemoteService } from '../../../../core/party/party-remote.service';
import { ToastService } from '../../../../core/shell/toast.service';
import { VocalRangeModal } from '../../../../shared/modals/vocal-range-modal/vocal-range-modal';

interface SingerRangeData {
  minHz: number | null;
  maxHz: number | null;
  minNote: string | null;
  maxNote: string | null;
  tessituraMinHz: number | null;
  tessituraMaxHz: number | null;
}

const VOICE_OPTIONS: readonly DropdownOption<ProfileVoiceType>[] = [
  { value: 'Uncalibrated', label: 'Uncalibrated' },
  ...VOCAL_PROFILE_PRESETS.map((preset) => ({
    value: preset.voiceType,
    label: preset.voiceType,
    badge: `${preset.minNote}–${preset.maxNote}`,
  })),
];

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

const CHARACTER_LABELS: Record<VocalCharacter, string> = {
  auto: '',
  male: 'Male',
  neutral: 'Neutral',
  female: 'Female',
};

const FORMANT_WARM_CEILING_HZ = 1480;
const FORMANT_BRIGHT_FLOOR_HZ = 1660;

function computeInitials(name: string, fallback = '?'): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return fallback;
  const pick = (segment: string) =>
    (segment.match(/[\p{L}\p{N}]/u)?.[0] ?? segment[0] ?? '').toUpperCase();
  if (parts.length >= 2) return `${pick(parts[0])}${pick(parts[1])}` || fallback;
  return pick(parts[0]) || fallback;
}

function rangeFromPreset(voice: ProfileVoiceType): SingerRangeData | null {
  const preset = VOCAL_PROFILE_PRESETS.find((p) => p.voiceType === voice);
  if (!preset?.minHz || !preset.maxHz) return null;
  return {
    minHz: preset.minHz,
    maxHz: preset.maxHz,
    minNote: preset.minNote,
    maxNote: preset.maxNote,
    tessituraMinHz: preset.tessituraMinHz,
    tessituraMaxHz: preset.tessituraMaxHz,
  };
}

function rangeFromProfile(profile: UserProfile): SingerRangeData | null {
  if (!profile.minHz || !profile.maxHz) return null;
  return {
    minHz: profile.minHz,
    maxHz: profile.maxHz,
    minNote: profile.minNote,
    maxNote: profile.maxNote,
    tessituraMinHz: profile.tessituraMinHz,
    tessituraMaxHz: profile.tessituraMaxHz,
  };
}

function formatToneLabel(formantHz?: number | null): string {
  if (typeof formantHz !== 'number' || !Number.isFinite(formantHz) || formantHz < 900 || formantHz > 2400) {
    return '';
  }
  if (formantHz < FORMANT_WARM_CEILING_HZ) return 'Warm tone';
  if (formantHz > FORMANT_BRIGHT_FLOOR_HZ) return 'Bright tone';
  return 'Balanced tone';
}

async function readImageFile(file: File): Promise<{ dataUrl?: string; error?: string }> {
  if (!file.type.startsWith('image/')) return { error: 'Choose an image file.' };
  if (file.size > 2_000_000) return { error: 'Image must be under 2 MB.' };
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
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
    });
    return { dataUrl };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Could not load photo.' };
  }
}

@Component({
  selector: 'app-singer-profiles-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    ColorPicker,
    Dropdown,
    InfoTip,
    Tooltip,
    VocalRangeModal,
    LucideCamera,
    LucideCheck,
    LucideCrown,
    LucideMic,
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
  readonly partyRemote = inject(PartyRemoteService);

  private readonly overlay = inject(Overlay);
  private readonly viewContainer = inject(ViewContainerRef);
  private readonly toast = inject(ToastService);
  private readonly calibrationTpl = viewChild.required<TemplateRef<unknown>>('calibrationTpl');
  private readonly addNameInput = viewChild<ElementRef<HTMLInputElement>>('addNameInput');
  private overlayRef: OverlayRef | null = null;

  readonly guests = computed(() => this.party.roster().filter((profile) => profile.isGuest));
  readonly voiceOptions = VOICE_OPTIONS;
  readonly voiceCharacterOptions = VOICE_CHARACTER_OPTIONS;
  readonly colorPresets = PROFILE_COLOR_PRESETS;

  // Inline "Add singer" creation card state
  readonly adding = signal(false);
  readonly addName = signal('');
  readonly addColor = signal<string>(PROFILE_COLOR_PRESETS[0]);
  readonly addAvatar = signal<string | null>(null);
  readonly addVoiceType = signal<ProfileVoiceType>('Uncalibrated');
  readonly addVoiceCharacter = signal<VocalCharacter>('auto');
  readonly addVocalFormantHz = signal<number | null>(null);
  readonly addRange = signal<SingerRangeData | null>(null);
  readonly addInitials = computed(() => computeInitials(this.addName(), '+'));
  readonly addRangeLabel = computed(() => {
    const r = this.addRange();
    return r?.minNote && r.maxNote ? `${r.minNote}–${r.maxNote}` : null;
  });

  // Inline "Edit singer" card state
  readonly editingProfileId = signal<string | null>(null);
  readonly editName = signal('');
  readonly editColor = signal<string>(PROFILE_COLOR_PRESETS[0]);
  readonly editAvatar = signal<string | null>(null);
  readonly editVoiceType = signal<ProfileVoiceType>('Uncalibrated');
  readonly editVoiceCharacter = signal<VocalCharacter>('auto');
  readonly editVocalFormantHz = signal<number | null>(null);
  readonly editRange = signal<SingerRangeData | null>(null);
  readonly editInitials = computed(() => computeInitials(this.editName(), '?'));
  readonly editRangeLabel = computed(() => {
    const r = this.editRange();
    return r?.minNote && r.maxNote ? `${r.minNote}–${r.maxNote}` : null;
  });

  readonly pendingDeleteId = signal<string | null>(null);
  readonly modalOpen = signal(false);
  readonly modalProfile = signal<UserProfile | null>(null);
  readonly error = signal('');

  private modalTarget: 'add' | 'edit' | 'direct' = 'direct';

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

  toggleAdding(): void {
    if (this.adding()) {
      this.cancelAdding();
      return;
    }
    this.error.set('');
    this.editingProfileId.set(null);
    this.pendingDeleteId.set(null);
    this.addName.set('');
    this.addAvatar.set(null);
    this.addVoiceType.set('Uncalibrated');
    this.addVoiceCharacter.set('auto');
    this.addVocalFormantHz.set(null);
    this.addRange.set(null);
    this.addColor.set(this.pickNextColor());
    this.adding.set(true);
    requestAnimationFrame(() => {
      this.addNameInput()?.nativeElement.focus({ preventScroll: true });
    });
  }

  cancelAdding(): void {
    this.adding.set(false);
    this.error.set('');
  }

  setAddVoiceType(voice: ProfileVoiceType): void {
    this.addVoiceType.set(voice);
    this.addVocalFormantHz.set(null);
    this.addRange.set(rangeFromPreset(voice));
  }

  async chooseAddPhoto(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file) return;
    const { dataUrl, error } = await readImageFile(file);
    if (error) {
      this.error.set(error);
      return;
    }
    if (dataUrl) {
      this.addAvatar.set(dataUrl);
      this.error.set('');
    }
  }

  clearAddPhoto(): void {
    this.addAvatar.set(null);
  }

  testAddRange(): void {
    this.error.set('');
    const r = this.addRange();
    this.modalTarget = 'add';
    this.modalProfile.set({
      id: 'draft-new',
      name: this.addName().trim() || 'New Singer',
      initials: this.addInitials(),
      avatar: this.addAvatar(),
      accentColor: this.addColor(),
      voiceType: this.addVoiceType(),
      voiceCharacter: this.addVoiceCharacter(),
      vocalFormantHz: this.addVocalFormantHz(),
      minHz: r?.minHz ?? null,
      maxHz: r?.maxHz ?? null,
      minNote: r?.minNote ?? null,
      maxNote: r?.maxNote ?? null,
      tessituraMinHz: r?.tessituraMinHz ?? null,
      tessituraMaxHz: r?.tessituraMaxHz ?? null,
      isGuest: false,
    });
    this.modalOpen.set(true);
  }

  saveNewProfile(): void {
    const name = this.addName().trim();
    if (!name) {
      this.error.set('Enter a singer name.');
      return;
    }
    const r = this.addRange();
    const profile: UserProfile = {
      id: `profile-${Date.now().toString(36)}`,
      name,
      initials: computeInitials(name, '?'),
      avatar: this.addAvatar(),
      accentColor: this.addColor(),
      voiceType: this.addVoiceType(),
      voiceCharacter: this.addVoiceCharacter(),
      vocalFormantHz: this.addVocalFormantHz(),
      minHz: r?.minHz ?? null,
      maxHz: r?.maxHz ?? null,
      minNote: r?.minNote ?? null,
      maxNote: r?.maxNote ?? null,
      tessituraMinHz: r?.tessituraMinHz ?? null,
      tessituraMaxHz: r?.tessituraMaxHz ?? null,
      isGuest: false,
    };
    try {
      this.party.saveProfile(profile);
      this.adding.set(false);
      this.error.set('');
      this.toast.notify({
        slotKey: `singer:${profile.id}`,
        category: 'remote',
        kind: 'success',
        eyebrow: 'Singer added',
        message: profile.name,
        detail: this.profileMetaLine(profile),
        avatar: {
          name: profile.name,
          initials: profile.initials,
          imageUrl: profile.avatar,
          accentColor: profile.accentColor,
          badge: 'added',
        },
      });
    } catch (err: unknown) {
      this.error.set(err instanceof Error ? err.message : 'Could not save new singer.');
    }
  }

  startRecalibrating(profile: UserProfile): void {
    this.error.set('');
    this.modalTarget = 'direct';
    this.modalProfile.set(profile);
    this.modalOpen.set(true);
  }

  startEditing(profile: UserProfile): void {
    this.error.set('');
    this.adding.set(false);
    this.pendingDeleteId.set(null);
    this.editingProfileId.set(profile.id);
    this.editName.set(profile.name);
    this.editColor.set(profile.accentColor);
    this.editAvatar.set(profile.avatar);
    this.editVoiceType.set(profile.voiceType);
    this.editVoiceCharacter.set(profile.voiceCharacter ?? 'auto');
    this.editVocalFormantHz.set(profile.vocalFormantHz ?? null);
    this.editRange.set(rangeFromProfile(profile));
  }

  cancelEditing(): void {
    this.editingProfileId.set(null);
    this.error.set('');
  }

  setEditVoiceType(voice: ProfileVoiceType): void {
    this.editVoiceType.set(voice);
    this.editVocalFormantHz.set(null);
    this.editRange.set(rangeFromPreset(voice));
  }

  testEditRange(): void {
    const profileId = this.editingProfileId();
    const existing = this.party.savedProfiles().find((item) => item.id === profileId);
    if (!existing) return;
    this.error.set('');
    const r = this.editRange();
    this.modalTarget = 'edit';
    this.modalProfile.set({
      ...existing,
      id: 'draft-edit',
      name: this.editName().trim() || existing.name,
      initials: this.editInitials(),
      avatar: this.editAvatar(),
      accentColor: this.editColor(),
      voiceType: this.editVoiceType(),
      voiceCharacter: this.editVoiceCharacter(),
      vocalFormantHz: this.editVocalFormantHz(),
      minHz: r?.minHz ?? null,
      maxHz: r?.maxHz ?? null,
      minNote: r?.minNote ?? null,
      maxNote: r?.maxNote ?? null,
      tessituraMinHz: r?.tessituraMinHz ?? null,
      tessituraMaxHz: r?.tessituraMaxHz ?? null,
    });
    this.modalOpen.set(true);
  }

  onCalibrationSaved(calibrated: UserProfile): void {
    const nextRange = rangeFromProfile(calibrated);
    if (this.modalTarget === 'add') {
      this.addVoiceType.set(calibrated.voiceType);
      this.addVocalFormantHz.set(calibrated.vocalFormantHz ?? null);
      this.addRange.set(nextRange);
    } else if (this.modalTarget === 'edit') {
      this.editVoiceType.set(calibrated.voiceType);
      this.editVocalFormantHz.set(calibrated.vocalFormantHz ?? null);
      this.editRange.set(nextRange);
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
    const r = this.editRange();
    const updated: UserProfile = {
      ...profile,
      id: profile.id,
      name,
      initials: computeInitials(name, '?'),
      avatar: this.editAvatar(),
      accentColor: this.editColor(),
      voiceType: this.editVoiceType(),
      voiceCharacter: this.editVoiceCharacter(),
      vocalFormantHz: this.editVocalFormantHz(),
      minHz: r?.minHz ?? null,
      maxHz: r?.maxHz ?? null,
      minNote: r?.minNote ?? null,
      maxNote: r?.maxNote ?? null,
      tessituraMinHz: r?.tessituraMinHz ?? null,
      tessituraMaxHz: r?.tessituraMaxHz ?? null,
      isGuest: false,
    };
    try {
      this.party.saveProfile(updated);
      this.editingProfileId.set(null);
      this.error.set('');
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
    } catch (error: unknown) {
      this.error.set(error instanceof Error ? error.message : 'Could not save singer.');
    }
  }

  clearEditPhoto(): void {
    this.editAvatar.set(null);
  }

  async chooseEditPhoto(event: Event): Promise<void> {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file) return;
    const { dataUrl, error } = await readImageFile(file);
    if (error) {
      this.error.set(error);
      return;
    }
    if (dataUrl) {
      this.editAvatar.set(dataUrl);
      this.error.set('');
    }
  }

  requestDelete(profileId: string): void {
    this.pendingDeleteId.set(profileId);
  }

  deleteProfile(profileId: string): void {
    const target = this.party.savedProfiles().find((p) => p.id === profileId) ?? null;
    this.party.deleteSavedProfile(profileId);
    this.pendingDeleteId.set(null);
    this.editingProfileId.set(null);
    if (target) {
      this.toast.notify({
        slotKey: `singer:${target.id}`,
        category: 'remote',
        kind: 'info',
        compact: true,
        message: `Deleted ${target.name}`,
        avatar: {
          name: target.name,
          initials: target.initials,
          imageUrl: target.avatar,
          accentColor: target.accentColor,
          badge: 'removed',
        },
        durationMs: 3000,
      });
    }
  }

  saveGuest(profileId: string): void {
    const guest = this.guests().find((g) => g.id === profileId) ?? null;
    try {
      this.party.promoteGuest(profileId);
      this.error.set('');
      if (guest) {
        this.toast.notify({
          slotKey: `singer:${guest.id}`,
          category: 'remote',
          kind: 'success',
          eyebrow: 'Profile saved',
          message: guest.name,
          detail: 'Saved to household singers',
          avatar: {
            name: guest.name,
            initials: guest.initials,
            imageUrl: guest.avatar,
            accentColor: guest.accentColor,
            badge: 'saved',
          },
        });
      }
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

  characterLabel(character?: VocalCharacter): string {
    return character ? CHARACTER_LABELS[character] ?? '' : '';
  }

  profileMetaLine(profile: UserProfile): string {
    const parts = [profile.voiceType, this.profileRange(profile)];
    const charLabel = this.characterLabel(profile.voiceCharacter);
    if (charLabel) parts.push(charLabel);
    const toneLabel = formatToneLabel(profile.vocalFormantHz);
    if (toneLabel) parts.push(toneLabel);
    return parts.join(' · ');
  }

  private pickNextColor(): string {
    const used = new Set(
      this.party.savedProfiles().map((p) => p.accentColor.toLowerCase()),
    );
    return (
      PROFILE_COLOR_PRESETS.find((c) => !used.has(c.toLowerCase())) ??
      PROFILE_COLOR_PRESETS[this.party.savedProfiles().length % PROFILE_COLOR_PRESETS.length]
    );
 
  }
}