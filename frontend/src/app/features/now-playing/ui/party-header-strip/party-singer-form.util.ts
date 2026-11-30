import { DropdownOption } from '../../../../shared/components/dropdown/dropdown';
import {
  ProfileVoiceType,
  UserProfile,
  VOCAL_PROFILE_PRESETS,
} from '../../../../shared/services/party-session.service';

export interface CalibratedRange {
  minHz: number | null;
  maxHz: number | null;
  minNote: string | null;
  maxNote: string | null;
  tessituraMinHz: number | null;
  tessituraMaxHz: number | null;
}

export const VOICE_DROPDOWN_OPTIONS: readonly DropdownOption<ProfileVoiceType>[] = [
  'Uncalibrated' as ProfileVoiceType,
  ...VOCAL_PROFILE_PRESETS.map((preset) => preset.voiceType),
].map((voice) => ({ value: voice, label: voice }));

export function voicePresetRange(voice: ProfileVoiceType): CalibratedRange | null {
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

export function hzToMidi(hz: number): number {
  return Math.round(69 + 12 * Math.log2(hz / 440));
}

export function midiToHz(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12);
}

/**
 * Single segment -> first letter/number ("Scott" -> "S").
 * Two+ space-separated segments -> first letter/number of first two segments ("Scott Ivan" -> "SI", "Singer 2" -> "S2").
 */
export function computeInitials(name: string | null | undefined, fallback = '?'): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return fallback;
  const pickChar = (segment: string): string =>
    (segment.match(/[\p{L}\p{N}]/u)?.[0] ?? segment[0] ?? '').toUpperCase();
  if (parts.length >= 2) {
    return `${pickChar(parts[0])}${pickChar(parts[1])}` || fallback;
  }
  return pickChar(parts[0]) || fallback;
}

export function singerInitial(profile: Pick<UserProfile, 'name' | 'initials'>): string {
  const fromName = computeInitials(profile.name, '');
  return fromName || profile.initials || '?';
}

export async function readAvatarImageFile(
  file: File,
): Promise<{ dataUrl?: string; error?: string }> {
  if (!file.type.startsWith('image/')) {
    return { error: 'Choose an image file.' };
  }
  if (file.size > 2_000_000) {
    return { error: 'Image must be smaller than 2 MB.' };
  }
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(reader.result as string), { once: true });
      reader.addEventListener('error', () => reject(reader.error), { once: true });
      reader.readAsDataURL(file);
    });
    return { dataUrl };
  } catch {
    return { error: 'Could not load photo.' };
  }
}