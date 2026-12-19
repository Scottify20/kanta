import { HttpClient } from '@angular/common/http';
import {
  DestroyRef,
  Injectable,
  NgZone,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { Subject, catchError, EMPTY, firstValueFrom } from 'rxjs';

import { API_URL } from '../api/api-config';
import { CatalogService } from '../catalog/catalog.service';
import { ToastIconName, ToastService } from '../shell/toast.service';
import { PartySessionService } from './party-session.service';
import {
  DEFAULT_REMOTE_PERMISSIONS,
  HostNowPlayingPayload,
  HostPartyStatePayload,
  HostPartySyncEvent,
  NetworkInterfaceOption,
  PartyPermissionMode,
  PartyRemoteConfigPatch,
  PartyRemoteStatus,
  RemoteActivityEvent,
  RemoteHostCommand,
  RemotePermissionKey,
  RemotePermissionPreset,
  RemotePermissions,
  RemoteScoreRecap,
  UserPermissionOverride,
} from './party-remote.models';

const STATE_MIRROR_DEBOUNCE_MS = 120;
const SSE_INITIAL_BACKOFF_MS = 1000;
const SSE_MAX_BACKOFF_MS = 12000;

function initialsFromName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return parts.slice(0, 2).map((p) => p[0]?.toUpperCase() ?? '').join('') || '?';
}

@Injectable({ providedIn: 'root' })
export class PartyRemoteService {
  private readonly http = inject(HttpClient);
  private readonly catalog = inject(CatalogService);
  private readonly partySession = inject(PartySessionService);
  private readonly toast = inject(ToastService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _status = signal<PartyRemoteStatus | null>(null);
  readonly status = this._status.asReadonly();

  readonly modalOpen = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');

  readonly enabled = computed(() => this._status()?.enabled === true);
  readonly qrUrl = computed(() => this._status()?.url ?? null);
  readonly port = computed(() => this._status()?.port ?? null);
  readonly connectedGuests = computed(() => this._status()?.connected_guests ?? 0);
  readonly permissionMode = computed<PartyPermissionMode>(
    () => this._status()?.permission_mode ?? 'full',
  );
  readonly permissionPreset = computed<RemotePermissionPreset>(
    () => this._status()?.permission_preset ?? 'basic',
  );
  readonly permissions = computed<RemotePermissions>(
    () => this._status()?.permissions ?? DEFAULT_REMOTE_PERMISSIONS,
  );
  readonly userPermissions = computed<Record<string, UserPermissionOverride>>(
    () => this._status()?.user_permissions ?? {},
  );
  readonly hostProfileId = computed<string | null>(() => this._status()?.host_profile_id ?? null);
  readonly hasHostPin = computed<boolean>(() => this._status()?.has_host_pin === true);
  readonly queueLimit = computed(() => this._status()?.queue_limit_per_guest ?? 0);
  readonly interfaces = computed<NetworkInterfaceOption[]>(
    () => this._status()?.interfaces ?? [],
  );
  readonly selectedIp = computed(() => this._status()?.selected_ip ?? null);

  readonly command$ = new Subject<RemoteHostCommand>();
  readonly activity$ = new Subject<RemoteActivityEvent>();

  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = SSE_INITIAL_BACKOFF_MS;
  private stateMirrorTimer: ReturnType<typeof setTimeout> | null = null;
  private applyingRemoteSync = false;
  private lastMirroredPartyJson = '';
  private destroyed = false;

  constructor() {
    // Hydrate initial status once on boot so Settings & Header show saved Host/PIN/preset immediately.
    void this.refreshStatus();

    // Keep loopback host SSE stream open whenever Party Remote is enabled.
    effect(() => {
      const isEnabled = this.enabled();
      untracked(() => {
        if (isEnabled) {
          this.openHostStream();
          this.scheduleHostPartyMirror(true);
        } else {
          this.closeHostStream();
          this.lastMirroredPartyJson = '';
        }
      });
    });

    // Automatically mirror host party session state to the backend whenever enabled.
    effect(() => {
      const isEnabled = this.enabled();
      const roster = this.partySession.roster();
      const activeSingerId = this.partySession.activeSingerId();
      const duetSingerId = this.partySession.duetSingerId();
      const queueAssignments = this.partySession.queueAssignments();
      const roundRobinEnabled = this.partySession.roundRobinEnabled();
      const autoAdjustKey = this.partySession.autoAdjustKey();

      if (!isEnabled) return;
      untracked(() => {
        if (this.applyingRemoteSync) return;
        this.scheduleHostPartyMirror(false, {
          roster,
          active_singer_id: activeSingerId,
          duet_singer_id: duetSingerId,
          queue_assignments: queueAssignments,
          round_robin_enabled: roundRobinEnabled,
          auto_adjust_key: autoAdjustKey,
        });
      });
    });

    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.closeHostStream();
      if (this.stateMirrorTimer) {
        clearTimeout(this.stateMirrorTimer);
        this.stateMirrorTimer = null;
      }
      this.command$.complete();
      this.activity$.complete();
    });
  }

  openModal(): void {
    this.error.set('');
    this.modalOpen.set(true);
    void this.refreshStatus();
  }

  closeModal(): void {
    this.modalOpen.set(false);
  }

  async refreshStatus(): Promise<PartyRemoteStatus | null> {
    try {
      const next = await firstValueFrom(
        this.http.get<PartyRemoteStatus>(`${API_URL}/api/party-remote/status`),
      );
      this._status.set(next);
      return next;
    } catch (err) {
      console.warn('Could not fetch Party Remote status:', err);
      return null;
    }
  }

  async setEnabled(enabled: boolean): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    this.error.set('');
    try {
      const endpoint = enabled ? 'enable' : 'disable';
      const next = await firstValueFrom(
        this.http.post<PartyRemoteStatus>(`${API_URL}/api/party-remote/${endpoint}`, {}),
      );
      this._status.set(next);
      if (enabled) {
        await this.flushHostPartyStateNow();
        this.toast.toggle('party-remote-toggle', 'Party Remote ready · Scan QR to join', {
          category: 'party',
          icon: 'users',
          accentColor: '#71cfa9',
        });
      } else {
        this.toast.toggle('party-remote-toggle', 'Party Remote turned off', {
          category: 'party',
          icon: 'users',
          accentColor: '#94a3b8',
        });
      }
      return true;
    } catch (err: unknown) {
      const detail = this.extractError(
        err,
        enabled ? 'Could not start Party Remote.' : 'Could not stop Party Remote.',
      );
      this.error.set(detail);
      this.toast.error(detail);
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async rotateToken(): Promise<boolean> {
    if (this.busy() || !this.enabled()) return false;
    this.busy.set(true);
    this.error.set('');
    try {
      const next = await firstValueFrom(
        this.http.post<PartyRemoteStatus>(`${API_URL}/api/party-remote/rotate`, {}),
      );
      this._status.set(next);
      this.toast.toggle(
        'party-remote-rotate',
        'New QR code generated · Previous guests disconnected',
        {
          category: 'party',
          icon: 'refresh',
          accentColor: '#6fd3e3',
        },
      );
      return true;
    } catch (err: unknown) {
      const detail = this.extractError(err, 'Could not rotate QR code.');
      this.error.set(detail);
      this.toast.error(detail);
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async updateConfig(patch: PartyRemoteConfigPatch): Promise<boolean> {
    this.error.set('');
    try {
      const next = await firstValueFrom(
        this.http.patch<PartyRemoteStatus>(`${API_URL}/api/party-remote/config`, patch),
      );
      this._status.set(next);
      return true;
    } catch (err: unknown) {
      const detail = this.extractError(err, 'Could not update Party Remote settings.');
      this.error.set(detail);
      this.toast.error(detail);
      return false;
    }
  }

  setPermissionMode(mode: PartyPermissionMode): void {
    void this.updateConfig({ permission_mode: mode });
  }

  setPermissionPreset(preset: Exclude<RemotePermissionPreset, 'custom'>): void {
    if (this.permissionPreset() === preset) return;
    void this.updateConfig({ permission_preset: preset });
  }

  togglePermission(key: RemotePermissionKey, value: boolean): void {
    const next = { ...this.permissions(), [key]: value };
    void this.updateConfig({ permissions: next });
  }

  setUserPermissions(singerId: string, override: UserPermissionOverride | null): void {
    if (!singerId) return;
    const current = { ...this.userPermissions() };
    if (override === null) {
      delete current[singerId];
    } else {
      current[singerId] = override;
    }
    void this.updateConfig({ user_permissions: current });
  }

  setHostProfileId(profileId: string | null): void {
    const clean = (profileId || '').trim();
    if (!clean) {
      if (!this.hostProfileId()) return;
      void this.updateConfig({ clear_host_profile: true });
      return;
    }
    if (this.hostProfileId() === clean) return;
    void this.updateConfig({ host_profile_id: clean });
  }

  async setHostPin(pin: string): Promise<boolean> {
    this.error.set('');
    try {
      const next = await firstValueFrom(
        this.http.put<PartyRemoteStatus>(`${API_URL}/api/party-remote/host-pin`, { pin }),
      );
      this._status.set(next);
      this.toast.toggle(
        'party-remote-pin',
        pin.trim()
          ? 'Host PIN saved · Remote host unlock enabled'
          : 'Host PIN removed · Permissions locked to this device',
        {
          category: 'remote',
          icon: 'check',
          accentColor: pin.trim() ? '#71cfa9' : '#94a3b8',
        },
      );
      return true;
    } catch (err: unknown) {
      const detail = this.extractError(err, 'Could not save Host PIN.');
      this.error.set(detail);
      this.toast.error(detail);
      return false;
    }
  }

  async clearHostPin(): Promise<boolean> {
    return this.setHostPin('');
  }

  setQueueLimit(limit: number): void {
    const clamped = Math.max(0, Math.min(10, Math.round(limit)));
    if (this.queueLimit() === clamped) return;
    void this.updateConfig({ queue_limit_per_guest: clamped });
  }

  setSelectedIp(ip: string): void {
    if (!ip || this.selectedIp() === ip) return;
    void this.updateConfig({ selected_ip: ip });
  }

  pushNowPlaying(payload: HostNowPlayingPayload): void {
    if (!this.enabled()) return;
    this.http
      .put(`${API_URL}/api/party-remote/now-playing`, payload)
      .pipe(catchError(() => EMPTY))
      .subscribe();
  }

  pushActiveRecap(recap: RemoteScoreRecap | null): void {
    if (!this.enabled()) return;
    this.http
      .put(`${API_URL}/api/party-remote/recap`, { recap })
      .pipe(catchError(() => EMPTY))
      .subscribe();
  }

  private handleRemoteActivity(activity: RemoteActivityEvent): void {
    this.activity$.next(activity);
    if (
      activity.kind === 'range_updated' ||
      activity.kind === 'profile_updated' ||
      activity.kind === 'profile_promoted'
    ) {
      this.partySession.hydrateProfilesFromBackend();
    }
    if (activity.kind === 'metadata_updated') {
      void this.catalog.load(true);
    }

    const message = (activity.message || '').trim();
    if (!message) return;

    let icon: ToastIconName = 'users';
    let accentColor = activity.singer?.accentColor || activity.accent_color || '#6fd3e3';
    let slotKey: string | undefined;

    switch (activity.kind) {
      case 'guest_joined':
        icon = 'user-plus';
        accentColor = activity.singer?.accentColor || activity.accent_color || '#71cfa9';
        break;
      case 'song_queued':
        icon = 'queue';
        accentColor = activity.singer?.accentColor || '#71cfa9';
        break;
      case 'song_removed':
        icon = 'trash';
        accentColor = '#f59e0b';
        break;
      case 'song_reassigned':
        icon = 'users';
        accentColor = '#b6a8e6';
        slotKey = 'party-remote-assign';
        break;
      case 'queue_reordered':
        icon = 'queue';
        accentColor = '#6fd3e3';
        slotKey = 'party-remote-reorder';
        break;
      case 'range_updated':
        icon = 'sliders';
        accentColor = '#6fd3e3';
        slotKey = 'party-remote-range';
        break;
      case 'profile_updated':
        icon = 'users';
        accentColor = activity.singer?.accentColor || '#6fd3e3';
        slotKey = 'party-remote-profile';
        break;
      case 'profile_promoted':
        icon = 'user-plus';
        accentColor = '#71cfa9';
        break;
      case 'metadata_updated':
        icon = 'music';
        accentColor = '#b6a8e6';
        slotKey = 'party-remote-metadata';
        break;
      case 'host_unlocked':
        icon = 'check';
        accentColor = '#fbbf24';
        slotKey = 'party-remote-host-unlock';
        break;
      case 'permissions_updated':
        icon = 'sliders';
        accentColor = '#fbbf24';
        slotKey = 'party-remote-perms';
        break;
    }

    const avatar =
      activity.singer?.name
        ? {
            name: activity.singer.name,
            initials: activity.singer.initials || initialsFromName(activity.singer.name),
            imageUrl: this.resolveHostCoverUrl(activity.singer.avatar) ?? null,
            accentColor: activity.singer.accentColor || accentColor,
            badge: activity.kind === 'guest_joined' ? ('added' as const) : undefined,
          }
        : activity.kind === 'guest_joined' && activity.singer_name
          ? {
              name: activity.singer_name,
              initials: initialsFromName(activity.singer_name),
              accentColor,
              badge: 'added' as const,
            }
          : undefined;

    const resolvedCover = this.resolveHostCoverUrl(activity.cover_url);
    const covers = resolvedCover ? [resolvedCover] : undefined;
    const category =
      activity.kind === 'song_queued' ||
      activity.kind === 'song_removed' ||
      activity.kind === 'song_reassigned' ||
      activity.kind === 'queue_reordered'
        ? ('remote-queue' as const)
        : ('remote-party' as const);

    if (slotKey && !covers && !avatar) {
      this.toast.toggle(slotKey, message, {
        category,
        icon,
        accentColor,
        source: 'remote',
      });
    } else {
      this.toast.notify({
        slotKey,
        category,
        kind: 'info',
        message,
        icon,
        accentColor,
        avatar,
        covers,
        source: 'remote',
      });
    }
  }

  private resolveHostCoverUrl(url: string | null | undefined): string | null {
    const raw = (url || '').trim();
    if (!raw) return null;
    if (/^(data:|blob:|https?:\/\/)/i.test(raw)) return raw;
    let path = raw;
    if (path.startsWith('/rapi/cover/default/')) {
      path = `/media/${path.slice('/rapi/cover/default/'.length)}`;
    } else if (path.startsWith('/rapi/cover/midi/')) {
      path = `/media-midi/${path.slice('/rapi/cover/midi/'.length)}`;
    } else if (path.startsWith('/rapi/cover/root-')) {
      const rest = path.slice('/rapi/cover/root-'.length);
      path = `/media-roots/${rest}`;
    }
    return path.startsWith('/') ? `${API_URL}${path}` : `${API_URL}/${path}`;
  }

  private buildCurrentHostPartyPayload(): HostPartyStatePayload {
    return {
      roster: this.partySession.roster(),
      active_singer_id: this.partySession.activeSingerId(),
      duet_singer_id: this.partySession.duetSingerId(),
      queue_assignments: this.partySession.queueAssignments(),
      round_robin_enabled: this.partySession.roundRobinEnabled(),
      auto_adjust_key: this.partySession.autoAdjustKey(),
    };
  }

  private async flushHostPartyStateNow(): Promise<void> {
    if (this.stateMirrorTimer) {
      clearTimeout(this.stateMirrorTimer);
      this.stateMirrorTimer = null;
    }
    const payload = this.buildCurrentHostPartyPayload();
    const serialized = JSON.stringify(payload);
    this.lastMirroredPartyJson = serialized;
    try {
      await firstValueFrom(this.http.put(`${API_URL}/api/party-remote/host-state`, payload));
    } catch {
      // ignore transient errors; next mutation will retry
    }
  }

  private scheduleHostPartyMirror(force: boolean, explicit?: HostPartyStatePayload): void {
    if (this.stateMirrorTimer) {
      clearTimeout(this.stateMirrorTimer);
      this.stateMirrorTimer = null;
    }
    this.stateMirrorTimer = setTimeout(() => {
      this.stateMirrorTimer = null;
      if (!this.enabled() || this.destroyed) return;
      const payload = explicit ?? this.buildCurrentHostPartyPayload();
      const serialized = JSON.stringify(payload);
      if (!force && serialized === this.lastMirroredPartyJson) return;
      this.lastMirroredPartyJson = serialized;
      this.http
        .put(`${API_URL}/api/party-remote/host-state`, payload)
        .pipe(catchError(() => EMPTY))
        .subscribe();
    }, force ? 0 : STATE_MIRROR_DEBOUNCE_MS);
  }

  private openHostStream(): void {
    if (this.destroyed || this.eventSource || typeof EventSource === 'undefined') return;
    this.clearReconnectTimer();

    this.ngZone.runOutsideAngular(() => {
      const es = new EventSource(`${API_URL}/api/party-remote/host-stream`);
      this.eventSource = es;

      es.addEventListener('open', () => {
        this.reconnectDelayMs = SSE_INITIAL_BACKOFF_MS;
      });

      es.addEventListener('status_changed', (event: MessageEvent<string>) => {
        try {
          const parsed = JSON.parse(event.data) as PartyRemoteStatus;
          this.ngZone.run(() => this._status.set(parsed));
        } catch {
          // ignore malformed event
        }
      });

      es.addEventListener('party_sync', (event: MessageEvent<string>) => {
        try {
          const parsed = JSON.parse(event.data) as HostPartySyncEvent;
          this.ngZone.run(() => {
            this.applyingRemoteSync = true;
            try {
              this.partySession.applyRemotePartySync(parsed);
              this.lastMirroredPartyJson = JSON.stringify(this.buildCurrentHostPartyPayload());
            } finally {
              this.applyingRemoteSync = false;
            }
          });
        } catch {
          // ignore malformed event
        }
      });

      es.addEventListener('host_command', (event: MessageEvent<string>) => {
        try {
          const cmd = JSON.parse(event.data) as RemoteHostCommand;
          this.ngZone.run(() => this.command$.next(cmd));
        } catch {
          // ignore malformed event
        }
      });

      es.addEventListener('remote_activity', (event: MessageEvent<string>) => {
        try {
          const activity = JSON.parse(event.data) as RemoteActivityEvent;
          this.ngZone.run(() => this.handleRemoteActivity(activity));
        } catch {
          // ignore malformed event
        }
      });

      es.addEventListener('error', () => {
        if (this.eventSource !== es) return;
        es.close();
        this.eventSource = null;
        if (this.destroyed || !untracked(() => this.enabled())) return;
        const delay = this.reconnectDelayMs;
        this.reconnectDelayMs = Math.min(SSE_MAX_BACKOFF_MS, Math.round(this.reconnectDelayMs * 1.8));
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.destroyed && untracked(() => this.enabled())) {
            this.openHostStream();
          }
        }, delay);
      });
    });
  }

  private closeHostStream(): void {
    this.clearReconnectTimer();
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.reconnectDelayMs = SSE_INITIAL_BACKOFF_MS;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private extractError(err: unknown, fallback: string): string {
    if (err && typeof err === 'object') {
      const maybe = err as { error?: { detail?: string }; message?: string };
      if (typeof maybe.error?.detail === 'string' && maybe.error.detail.trim()) {
        return maybe.error.detail.trim();
      }
      if (typeof maybe.message === 'string' && maybe.message.trim()) {
        return maybe.message.trim();
      }
    }
    return fallback;
  }
}
