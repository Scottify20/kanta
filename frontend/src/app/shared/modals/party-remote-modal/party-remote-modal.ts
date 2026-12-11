import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import {
  LucideCheck,
  LucideChevronDown,
  LucideCopy,
  LucideCrown,
  LucideKeyRound,
  LucideLock,
  LucideQrCode,
  LucideRefreshCw,
  LucideShield,
  LucideSlidersHorizontal,
  LucideUserCheck,
  LucideUsers,
  LucideWifi,
  LucideX,
} from '@lucide/angular';

import {
  PERMISSION_PRESET_OPTIONS,
  PermissionMetaItem,
  REMOTE_PERMISSION_META,
  RemotePermissionKey,
  RemotePermissionPreset,
  UserPermissionOverride,
} from '../../../core/party/party-remote.models';
import { PartyRemoteService } from '../../../core/party/party-remote.service';
import { PartySessionService } from '../../../core/party/party-session.service';
import { ToastService } from '../../../core/shell/toast.service';
import { Tooltip } from '../../directives/tooltip.directive';
import { Dropdown, DropdownOption } from '../../ui/dropdown/dropdown';
import { InfoTip } from '../../ui/info-tip/info-tip';
import { ModalShell } from '../../ui/modal-shell/modal-shell';
import { generateQrSvg } from '../../util/qr-svg';

interface QueueLimitOption {
  value: number;
  label: string;
}

const QUEUE_LIMIT_OPTIONS: readonly QueueLimitOption[] = [
  { value: 0, label: 'Off' },
  { value: 1, label: '1' },
  { value: 2, label: '2' },
  { value: 3, label: '3' },
  { value: 5, label: '5' },
];

const PERMISSION_GROUPS: readonly {
  id: PermissionMetaItem['group'];
  label: string;
  items: readonly PermissionMetaItem[];
}[] = [
  { id: 'queue', label: 'Queue & Assignments', items: REMOTE_PERMISSION_META.filter((m) => m.group === 'queue') },
  { id: 'playback', label: 'Playback Transport', items: REMOTE_PERMISSION_META.filter((m) => m.group === 'playback') },
  { id: 'singer', label: 'Singer Controls', items: REMOTE_PERMISSION_META.filter((m) => m.group === 'singer') },
  { id: 'mix', label: 'Mic & Stage Mix', items: REMOTE_PERMISSION_META.filter((m) => m.group === 'mix') },
  { id: 'party', label: 'Lyrics & Party', items: REMOTE_PERMISSION_META.filter((m) => m.group === 'party') },
];

type ModalTab = 'qr' | 'permissions';

@Component({
  selector: 'app-party-remote-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ModalShell,
    Dropdown,
    InfoTip,
    Tooltip,
    LucideQrCode,
    LucideRefreshCw,
    LucideCopy,
    LucideCheck,
    LucideChevronDown,
    LucideCrown,
    LucideKeyRound,
    LucideLock,
    LucideUsers,
    LucideUserCheck,
    LucideShield,
    LucideSlidersHorizontal,
    LucideWifi,
    LucideX,
  ],
  templateUrl: './party-remote-modal.html',
  styleUrl: './party-remote-modal.scss',
})
export class PartyRemoteModal {
  readonly remote = inject(PartyRemoteService);
  readonly party = inject(PartySessionService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly queueLimitOptions = QUEUE_LIMIT_OPTIONS;
  readonly presetOptions = PERMISSION_PRESET_OPTIONS;
  readonly permissionGroups = PERMISSION_GROUPS;

  readonly activeTab = signal<ModalTab>('qr');
  readonly copied = signal(false);
  readonly rotating = signal(false);

  // Host PIN inline editor state
  readonly pinEditing = signal(false);
  readonly pinInput = signal('');
  readonly pinSaving = signal(false);

  // Collapsible permission drawers
  readonly granularExpanded = signal(false);
  readonly perUserExpanded = signal(false);
  readonly selectedUserId = signal<string>('');

  private copiedTimer: ReturnType<typeof setTimeout> | null = null;
  private rotateTimer: ReturnType<typeof setTimeout> | null = null;

  readonly qrSvg = computed(() => {
    const url = this.remote.qrUrl();
    if (!url) return null;
    try {
      return generateQrSvg(url, 4);
    } catch {
      return null;
    }
  });

  readonly adapterOptions = computed<DropdownOption<string>[]>(() =>
    this.remote.interfaces().map((iface) => ({
      value: iface.ip,
      label: `${iface.name} · ${iface.ip}`,
      badge: iface.recommended ? 'Recommended' : iface.is_virtual ? 'Virtual / VPN' : undefined,
      hint: iface.description !== iface.name ? iface.description : undefined,
    })),
  );

  readonly hostProfileOptions = computed<DropdownOption<string>[]>(() => [
    { value: '', label: 'None (no designated host)' },
    ...this.party.savedProfiles().map((p) => ({
      value: p.id,
      label: p.name,
      badge: p.voiceType !== 'Uncalibrated' ? p.voiceType : undefined,
    })),
  ]);

  readonly allKnownSingers = computed(() => {
    const map = new Map<string, { id: string; name: string; isGuest: boolean; accentColor: string }>();
    for (const p of this.party.savedProfiles()) {
      map.set(p.id, { id: p.id, name: p.name, isGuest: false, accentColor: p.accentColor });
    }
    for (const p of this.party.roster()) {
      if (!map.has(p.id)) {
        map.set(p.id, { id: p.id, name: p.name, isGuest: Boolean(p.isGuest), accentColor: p.accentColor });
      }
    }
    return Array.from(map.values());
  });

  readonly singerOverrideOptions = computed<DropdownOption<string>[]>(() =>
    this.allKnownSingers().map((s) => {
      const hasOverride = Boolean(this.remote.userPermissions()[s.id]);
      return {
        value: s.id,
        label: s.name,
        badge: hasOverride ? 'Custom' : s.isGuest ? 'Guest' : undefined,
      };
    }),
  );

  readonly activeOverrideSingerId = computed(() => {
    const current = this.selectedUserId();
    const singers = this.allKnownSingers();
    if (current && singers.some((s) => s.id === current)) return current;
    return singers[0]?.id ?? '';
  });

  readonly activeUserOverride = computed<UserPermissionOverride | null>(() => {
    const sid = this.activeOverrideSingerId();
    if (!sid) return null;
    return this.remote.userPermissions()[sid] ?? null;
  });

  readonly customUserCount = computed(
    () => Object.keys(this.remote.userPermissions()).length,
  );

  readonly activePresetSummary = computed(() => {
    const preset = this.remote.permissionPreset();
    if (preset === 'custom') return 'Custom granular permissions active';
    return this.presetOptions.find((p) => p.id === preset)?.summary ?? '';
  });

  readonly hasMultipleAdapters = computed(() => this.remote.interfaces().length > 1);

  readonly guestCountLabel = computed(() => {
    const count = this.remote.connectedGuests();
    return count === 1 ? '1 guest connected' : `${count} guests connected`;
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.copiedTimer) clearTimeout(this.copiedTimer);
      if (this.rotateTimer) clearTimeout(this.rotateTimer);
    });
  }

  close(): void {
    this.pinEditing.set(false);
    this.pinInput.set('');
    this.remote.closeModal();
  }

  onToggleEnabled(enabled: boolean): void {
    void this.remote.setEnabled(enabled);
  }

  onPresetChange(preset: Exclude<RemotePermissionPreset, 'custom'>): void {
    this.remote.setPermissionPreset(preset);
  }

  onTogglePermission(key: RemotePermissionKey, checked: boolean): void {
    this.remote.togglePermission(key, checked);
  }

  onQueueLimit(limit: number): void {
    this.remote.setQueueLimit(limit);
  }

  onAdapterChange(ip: string): void {
    this.remote.setSelectedIp(ip);
  }

  onHostProfileChange(id: string): void {
    this.remote.setHostProfileId(id || null);
  }

  startPinEdit(): void {
    this.pinInput.set('');
    this.pinEditing.set(true);
  }

  cancelPinEdit(): void {
    this.pinInput.set('');
    this.pinEditing.set(false);
  }

  async saveHostPin(): Promise<void> {
    const clean = this.pinInput().trim();
    if (clean.length < 4) {
      this.toast.error('Host PIN must be at least 4 characters.');
      return;
    }
    this.pinSaving.set(true);
    const ok = await this.remote.setHostPin(clean);
    this.pinSaving.set(false);
    if (ok) {
      this.pinInput.set('');
      this.pinEditing.set(false);
    }
  }

  async removeHostPin(): Promise<void> {
    this.pinSaving.set(true);
    const ok = await this.remote.clearHostPin();
    this.pinSaving.set(false);
    if (ok) {
      this.pinInput.set('');
      this.pinEditing.set(false);
    }
  }

  onSelectOverrideUser(id: string): void {
    this.selectedUserId.set(id);
  }

  onUserPresetChange(preset: Exclude<RemotePermissionPreset, 'custom'> | 'default'): void {
    const sid = this.activeOverrideSingerId();
    if (!sid) return;
    if (preset === 'default') {
      this.remote.setUserPermissions(sid, null);
      return;
    }
    const existing = this.activeUserOverride();
    this.remote.setUserPermissions(sid, {
      preset,
      overrides: existing?.overrides ?? {},
    });
  }

  userEffectiveValue(key: RemotePermissionKey): boolean {
    const ov = this.activeUserOverride();
    if (ov?.overrides && typeof ov.overrides[key] === 'boolean') {
      return ov.overrides[key]!;
    }
    if (ov?.preset) {
      if (ov.preset === 'co_host') return true;
      if (ov.preset === 'queue_only') {
        return (
          key === 'queue_add' ||
          key === 'queue_remove_own' ||
          key === 'singer_edit_range' ||
          key === 'singer_edit_profile'
        );
      }
      if (ov.preset === 'full') {
        return key !== 'party_manage' && key !== 'catalog_edit_metadata';
      }
      if (ov.preset === 'basic') {
        return (
          key === 'queue_add' ||
          key === 'queue_remove_own' ||
          key === 'queue_manage_all' ||
          key === 'queue_reassign' ||
          key === 'playback_play_pause' ||
          key === 'playback_skip' ||
          key === 'singer_key' ||
          key === 'singer_guide_vocal' ||
          key === 'singer_timbre' ||
          key === 'singer_edit_range' ||
          key === 'singer_edit_profile' ||
          key === 'mic_mute'
        );
      }
    }
    return this.remote.permissions()[key];
  }

  onUserTogglePermission(key: RemotePermissionKey, checked: boolean): void {
    const sid = this.activeOverrideSingerId();
    if (!sid) return;
    const existing = this.activeUserOverride();
    const nextOverrides: Partial<Record<RemotePermissionKey, boolean>> = {
      ...(existing?.overrides ?? {}),
      [key]: checked,
    };
    this.remote.setUserPermissions(sid, {
      preset: existing?.preset ?? null,
      overrides: nextOverrides,
    });
  }

  clearUserOverride(): void {
    const sid = this.activeOverrideSingerId();
    if (!sid) return;
    this.remote.setUserPermissions(sid, null);
  }

  async onRotateCode(): Promise<void> {
    if (this.remote.busy()) return;
    this.rotating.set(true);
    await this.remote.rotateToken();
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    this.rotateTimer = setTimeout(() => {
      this.rotating.set(false);
      this.rotateTimer = null;
    }, 260);
  }

  async copyUrl(): Promise<void> {
    const url = this.remote.qrUrl();
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      this.copied.set(true);
      this.toast.toggle('party-remote-copy', 'Party Remote link copied', {
        category: 'remote',
        icon: 'check',
        accentColor: '#71cfa9',
      });
      if (this.copiedTimer) clearTimeout(this.copiedTimer);
      this.copiedTimer = setTimeout(() => {
        this.copied.set(false);
        this.copiedTimer = null;
      }, 2000);
    } catch {
      this.toast.error('Could not copy link. Check clipboard permissions.');
    }
  }
}
