import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import {
  LucideBookmark,
  LucideChevronDown,
  LucideCrown,
  LucideKeyRound,
  LucideLock,
  LucideShield,
  LucideSlidersHorizontal,
  LucideUnlock,
  LucideUserCheck,
  LucideX,
} from '@lucide/angular';

import {
  PERMISSION_PRESET_OPTIONS,
  REMOTE_PERMISSION_META,
  RemotePermissionKey,
  RemotePermissionPreset,
} from '../../../../core/party/party-remote.models';
import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';
import { RemoteSelect, type RemoteSelectOption } from '../remote-select/remote-select';

const QUEUE_LIMITS = [
  { value: 0, label: 'Off' },
  { value: 1, label: '1' },
  { value: 2, label: '2' },
  { value: 3, label: '3' },
  { value: 5, label: '5' },
] as const;

@Component({
  selector: 'app-remote-host-sheet',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    LucideBookmark,
    LucideChevronDown,
    LucideCrown,
    LucideKeyRound,
    LucideLock,
    LucideShield,
    LucideSlidersHorizontal,
    LucideUnlock,
    LucideUserCheck,
    LucideX,
    RemoteSelect,
  ],
  template: `
    <div class="sheet-backdrop" role="presentation" (click)="api.closeHostSheet()">
      <section
        class="sheet-surface"
        role="dialog"
        aria-modal="true"
        aria-labelledby="host-sheet-title"
        (click)="$event.stopPropagation()"
      >
        <div class="sheet-handle" aria-hidden="true"></div>

        <header class="sheet-head">
          <div class="head-copy">
            <span class="head-eyebrow">
              <svg lucideCrown [size]="13" aria-hidden="true"></svg>
              <span>Host Controls</span>
            </span>
            <h2 id="host-sheet-title">
              {{
                api.hostUnlocked()
                  ? 'Host Mode Active'
                  : api.hasHostPin()
                    ? 'Unlock Host Remote'
                    : 'Desktop-Only Admin'
              }}
            </h2>
          </div>
          <button
            type="button"
            class="close-btn"
            aria-label="Close host controls"
            (click)="api.closeHostSheet()"
          >
            <svg lucideX [size]="18" aria-hidden="true"></svg>
          </button>
        </header>

        <div class="sheet-body">
          @if (!api.hasHostPin()) {
            <div class="info-card">
              <svg lucideLock [size]="22" aria-hidden="true"></svg>
              <strong>No Host PIN is set</strong>
              <p>
                Permissions can only be changed on the host computer. To unlock Host controls from
                your phone, set a Host PIN inside Kanta’s Party Remote modal on the desktop.
              </p>
            </div>
          } @else if (!api.hostUnlocked()) {
            <form class="pin-form" (submit)="submitPin($event)">
              <p class="pin-desc">
                Enter the Host PIN set on the host PC to unlock full remote controls and manage
                guest permissions from this phone.
              </p>

              @if (pinError()) {
                <div class="error-box" role="alert">{{ pinError() }}</div>
              }

              <input
                type="password"
                class="pin-input"
                autocomplete="current-password"
                placeholder="Host PIN"
                maxlength="32"
                [value]="pinValue()"
                (input)="pinValue.set($any($event.target).value)"
              />

              <button
                type="submit"
                class="cta-btn"
                [disabled]="unlocking() || !pinValue().trim()"
              >
                <svg lucideKeyRound [size]="17" aria-hidden="true"></svg>
                <span>{{ unlocking() ? 'Verifying…' : 'Unlock Host Mode' }}</span>
              </button>
            </form>
          } @else if (api.adminConfig(); as cfg) {
            <div class="unlocked-banner">
              <svg lucideUnlock [size]="16" aria-hidden="true"></svg>
              <span>Full controls &amp; queue management unlocked for this phone.</span>
            </div>

            <!-- Global Preset -->
            <div class="admin-block">
              <span class="block-label">
                <svg lucideShield [size]="13" aria-hidden="true"></svg>
                <span>Guest preset</span>
                @if (cfg.permission_preset === 'custom') {
                  <span class="custom-badge">Custom</span>
                }
              </span>
              <div class="preset-grid">
                @for (preset of presetOptions; track preset.id) {
                  <button
                    type="button"
                    class="choice-chip"
                    [class.is-active]="cfg.permission_preset === preset.id"
                    (click)="setGlobalPreset(preset.id)"
                  >
                    {{ preset.label }}
                  </button>
                }
              </div>
            </div>

            <!-- Per-Guest Queue Limit -->
            <div class="admin-block">
              <span class="block-label">Queue limit per guest</span>
              <div class="limit-grid">
                @for (opt of queueLimits; track opt.value) {
                  <button
                    type="button"
                    class="choice-chip tabular"
                    [class.is-active]="cfg.queue_limit_per_guest === opt.value"
                    (click)="setQueueLimit(opt.value)"
                  >
                    {{ opt.label }}
                  </button>
                }
              </div>
            </div>

            <!-- Collapsible Granular Permissions -->
            <div class="accordion">
              <button
                type="button"
                class="acc-trigger"
                [attr.aria-expanded]="granularOpen()"
                (click)="granularOpen.set(!granularOpen())"
              >
                <span class="acc-title">
                  <svg lucideSlidersHorizontal [size]="15" aria-hidden="true"></svg>
                  <span>Granular guest permissions</span>
                </span>
                <svg
                  lucideChevronDown
                  [size]="16"
                  class="chevron"
                  [class.is-open]="granularOpen()"
                  aria-hidden="true"
                ></svg>
              </button>

              @if (granularOpen()) {
                <div class="perm-list acc-panel">
                  @for (meta of permissionMeta; track meta.key) {
                    <label class="perm-row">
                      <span class="perm-text">
                        <strong>{{ meta.label }}</strong>
                        <small>{{ meta.description }}</small>
                      </span>
                      <input
                        type="checkbox"
                        class="r-switch"
                        [checked]="cfg.permissions[meta.key]"
                        (change)="toggleGlobalPerm(meta.key, $any($event.target).checked)"
                      />
                    </label>
                  }
                </div>
              }
            </div>

            <!-- Collapsible Per-Singer Elevated Permissions -->
            <div class="accordion">
              <button
                type="button"
                class="acc-trigger"
                [attr.aria-expanded]="perUserOpen()"
                (click)="perUserOpen.set(!perUserOpen())"
              >
                <span class="acc-title">
                  <svg lucideUserCheck [size]="15" aria-hidden="true"></svg>
                  <span>Per-singer permissions</span>
                </span>
                <svg
                  lucideChevronDown
                  [size]="16"
                  class="chevron"
                  [class.is-open]="perUserOpen()"
                  aria-hidden="true"
                ></svg>
              </button>

              @if (perUserOpen()) {
                <div class="per-user-body acc-panel">
                  <app-remote-select
                    label="Choose singer"
                    [fullWidth]="true"
                    [options]="singerSelectOptions()"
                    [value]="activeSingerId()"
                    (valueChange)="selectedSingerId.set($event)"
                  />

                  @if (activeSingerId(); as sid) {
                    <div class="preset-grid">
                      <button
                        type="button"
                        class="choice-chip"
                        [class.is-active]="!cfg.user_permissions[sid]"
                        (click)="setUserPreset(sid, null)"
                      >
                        Default
                      </button>
                      @for (preset of presetOptions; track preset.id) {
                        <button
                          type="button"
                          class="choice-chip"
                          [class.is-active]="cfg.user_permissions[sid]?.preset === preset.id"
                          (click)="setUserPreset(sid, preset.id)"
                        >
                          {{ preset.label }}
                        </button>
                      }
                    </div>

                    <div class="perm-list is-compact">
                      @for (meta of permissionMeta; track meta.key) {
                        <label class="perm-row">
                          <span class="perm-text">
                            <strong>{{ meta.label }}</strong>
                          </span>
                          <input
                            type="checkbox"
                            class="r-switch"
                            [checked]="userPermValue(sid, meta.key)"
                            (change)="toggleUserPerm(sid, meta.key, $any($event.target).checked)"
                          />
                        </label>
                      }
                    </div>
                  }
                </div>
              }
            </div>

            <!-- Collapsible Promote Session Guests -->
            @if (guestSingers().length > 0) {
              <div class="accordion">
                <button
                  type="button"
                  class="acc-trigger"
                  [attr.aria-expanded]="guestsOpen()"
                  (click)="guestsOpen.set(!guestsOpen())"
                >
                  <span class="acc-title">
                    <svg lucideBookmark [size]="15" aria-hidden="true"></svg>
                    <span>Promote session guests ({{ guestSingers().length }})</span>
                  </span>
                  <svg
                    lucideChevronDown
                    [size]="16"
                    class="chevron"
                    [class.is-open]="guestsOpen()"
                    aria-hidden="true"
                  ></svg>
                </button>

                @if (guestsOpen()) {
                  <div class="perm-list acc-panel">
                    @for (g of guestSingers(); track g.id) {
                      <div class="perm-row">
                        <span class="perm-text">
                          <strong>{{ g.name }}</strong>
                          <small>Session guest</small>
                        </span>
                        <button
                          type="button"
                          class="promote-btn"
                          [disabled]="promotingId() === g.id"
                          (click)="promoteGuest(g.id)"
                        >
                          <svg lucideBookmark [size]="14" aria-hidden="true"></svg>
                          <span>{{ promotingId() === g.id ? 'Saving...' : 'Save' }}</span>
                        </button>
                      </div>
                    }
                  </div>
                }
              </div>
            }

            <button type="button" class="lock-btn" (click)="lock()">
              <svg lucideLock [size]="16" aria-hidden="true"></svg>
              <span>Lock Host Mode</span>
            </button>
          }
        </div>
      </section>
    </div>
  `,
  styles: `
    .sheet-backdrop {
      position: fixed;
      inset: 0;
      z-index: 100;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      padding: 0.75rem 0.75rem calc(0.75rem + var(--remote-safe-bottom));
      box-sizing: border-box;
      background: rgba(5, 8, 12, 0.74);
    }

    @media (min-width: 560px) {
      .sheet-backdrop {
        align-items: center;
      }
    }

    .sheet-surface {
      width: min(30rem, 100%);
      max-height: min(92dvh, 54rem);
      display: flex;
      flex-direction: column;
      border-radius: 1.5rem;
      overflow: hidden;
      background: var(--remote-chrome);
      backdrop-filter: var(--remote-chrome-blur);
      -webkit-backdrop-filter: var(--remote-chrome-blur);
      box-shadow: var(--liquid-glass-sheen), 0 24px 58px rgba(0, 0, 0, 0.56);
    }

    .sheet-handle {
      width: 2.5rem;
      height: 0.24rem;
      margin: 0.6rem auto 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.24);
      flex-shrink: 0;
    }

    .sheet-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.9rem 1.2rem 0.7rem;
    }

    .head-eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      font-size: 0.7rem;
      font-weight: 750;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #fde68a;
    }

    .head-copy h2 {
      margin: 0.14rem 0 0;
      font-size: 1.12rem;
      font-weight: 700;
    }

    .close-btn {
      display: grid;
      place-items: center;
      width: 2.85rem;
      height: 2.85rem;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.09);
      color: #fff;
      cursor: pointer;
    }

    .sheet-body {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 0.85rem;
      padding: 0.25rem 1.15rem 1.5rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      touch-action: pan-y;
      -webkit-overflow-scrolling: touch;

      > * {
        flex: 0 0 auto;
      }
    }

    .info-card {
      display: grid;
      justify-items: center;
      gap: 0.45rem;
      padding: 1.4rem 1.1rem;
      border-radius: 1.1rem;
      background: var(--remote-card);
      text-align: center;
      color: rgba(255, 255, 255, 0.74);

      strong {
        color: #fff;
        font-size: 0.96rem;
      }

      p {
        margin: 0;
        font-size: 0.84rem;
        line-height: 1.48;
        color: rgba(255, 255, 255, 0.58);
      }
    }

    .pin-form {
      display: grid;
      gap: 0.8rem;
    }

    .pin-desc {
      margin: 0;
      font-size: 0.84rem;
      line-height: 1.45;
      color: rgba(255, 255, 255, 0.66);
    }

    .error-box {
      padding: 0.65rem 0.85rem;
      border-radius: 0.85rem;
      background: rgba(242, 114, 114, 0.18);
      color: #ffc5c5;
      font-size: 0.82rem;
      font-weight: 560;
    }

    .pin-input {
      width: 100%;
      min-height: 3.1rem;
      padding: 0 0.95rem;
      box-sizing: border-box;
      border: 0;
      border-radius: 0.95rem;
      background: rgba(10, 14, 20, 0.62);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.16);
      color: #fff;
      font-family: inherit;
      font-size: 16px;
    }

    .cta-btn,
    .lock-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      min-height: 3.15rem;
      border: 0;
      border-radius: 99rem;
      font: inherit;
      font-size: 0.92rem;
      font-weight: 680;
      cursor: pointer;

      &:active:not(:disabled) {
        transform: scale(0.97);
      }

      &:disabled {
        opacity: 0.48;
      }
    }

    .cta-btn {
      background: var(--liquid-glass-cta);
      box-shadow: var(--liquid-glass-cta-sheen);
      color: #fff;
    }

    .lock-btn {
      background: rgba(251, 191, 36, 0.16);
      color: #fde68a;
    }

    .unlocked-banner {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      padding: 0.7rem 0.85rem;
      border-radius: 0.95rem;
      background: rgba(251, 191, 36, 0.14);
      box-shadow: inset 0 1px 0 rgba(253, 230, 138, 0.28);
      color: #fde68a;
      font-size: 0.82rem;
      font-weight: 600;
    }

    .admin-block {
      display: grid;
      gap: 0.45rem;
    }

    .block-label {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-size: 0.74rem;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: rgba(255, 255, 255, 0.58);
    }

    .custom-badge {
      padding: 0.08rem 0.42rem;
      border-radius: 99rem;
      background: rgba(111, 211, 227, 0.22);
      color: #b7f3fc;
      font-size: 0.66rem;
    }

    .preset-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.45rem;
    }

    .limit-grid {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 0.4rem;
    }

    .choice-chip {
      min-height: 2.75rem;
      padding: 0 0.65rem;
      border: 0;
      border-radius: 0.85rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.8);
      font: inherit;
      font-size: 0.82rem;
      font-weight: 620;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .accordion {
      border-radius: 1rem;
      background: var(--remote-card);
      overflow: hidden;
    }

    .acc-trigger {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      min-height: 3.1rem;
      padding: 0 0.9rem;
      border: 0;
      background: transparent;
      color: #fff;
      font: inherit;
      font-size: 0.86rem;
      font-weight: 640;
      cursor: pointer;

      .chevron {
        color: rgba(255, 255, 255, 0.56);
        transition: transform 200ms var(--ease-spring-soft);

        &.is-open {
          transform: rotate(180deg);
        }
      }
    }

    .acc-title {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
    }

    .acc-panel {
      animation: accReveal 160ms var(--ease-out);
    }

    @keyframes accReveal {
      from {
        opacity: 0;
        transform: translate3d(0, -4px, 0);
      }
      to {
        opacity: 1;
        transform: translate3d(0, 0, 0);
      }
    }

    .perm-list,
    .per-user-body {
      display: grid;
      gap: 0.5rem;
      padding: 0.2rem 0.9rem 0.9rem;
    }

    .perm-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      min-height: 2.75rem;
      padding: 0.35rem 0.55rem;
      border-radius: 0.72rem;
      background: rgba(255, 255, 255, 0.04);
    }

    .perm-text {
      display: grid;
      gap: 0.08rem;
      min-width: 0;

      strong {
        font-size: 0.82rem;
        font-weight: 600;
      }

      small {
        font-size: 0.71rem;
        color: rgba(255, 255, 255, 0.52);
      }
    }

    .r-switch {
      appearance: none;
      width: 2.9rem;
      height: 1.7rem;
      flex-shrink: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.18);
      position: relative;
      cursor: pointer;

      &::after {
        content: '';
        position: absolute;
        top: 0.18rem;
        left: 0.18rem;
        width: 1.34rem;
        height: 1.34rem;
        border-radius: 50%;
        background: #fff;
        transition: transform 200ms var(--ease-spring-soft);
      }

      &:checked {
        background: #71cfa9;

        &::after {
          transform: translate3d(1.2rem, 0, 0);
        }
      }
    }

    .promote-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      min-height: 2.75rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 0.78rem;
      background: rgba(251, 191, 36, 0.16);
      box-shadow: inset 0 1px 0 rgba(253, 230, 138, 0.25);
      color: #fde68a;
      font: inherit;
      font-size: 0.8rem;
      font-weight: 700;
      cursor: pointer;
      flex-shrink: 0;

      &:active:not(:disabled) {
        transform: scale(0.96);
      }

      &:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
    }
  `,
})
export class RemoteHostSheet {
  readonly api = inject(RemoteApiService);
  private readonly sheetLock = inject(RemoteSheetLockService);
  private readonly destroyRef = inject(DestroyRef);

  readonly presetOptions = PERMISSION_PRESET_OPTIONS;
  readonly permissionMeta = REMOTE_PERMISSION_META;
  readonly queueLimits = QUEUE_LIMITS;

  readonly pinValue = signal('');
  readonly pinError = signal('');
  readonly unlocking = signal(false);
  readonly granularOpen = signal(false);
  readonly perUserOpen = signal(false);
  readonly guestsOpen = signal(false);
  readonly promotingId = signal<string | null>(null);
  readonly selectedSingerId = signal('');

  readonly guestSingers = computed(() => this.api.allSingers().filter((s) => s.isGuest));

  readonly singerSelectOptions = computed<RemoteSelectOption<string>[]>(() => {
    const cfg = this.api.adminConfig();
    return this.api.allSingers().map((s) => ({
      value: s.id,
      label: s.name,
      badge: cfg?.user_permissions[s.id] ? 'Custom' : s.isGuest ? 'Guest' : undefined,
    }));
  });

  readonly activeSingerId = computed(() => {
    const cur = this.selectedSingerId();
    const list = this.api.allSingers();
    if (cur && list.some((s) => s.id === cur)) return cur;
    return list[0]?.id ?? '';
  });

  constructor() {
    const release = this.sheetLock.acquire();
    this.destroyRef.onDestroy(release);
  }

  async submitPin(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.pinValue().trim() || this.unlocking()) return;
    this.unlocking.set(true);
    this.pinError.set('');
    const res = await this.api.unlockHost(this.pinValue());
    this.unlocking.set(false);
    if (res.ok) {
      this.pinValue.set('');
    } else {
      this.pinError.set(res.error || 'Incorrect Host PIN.');
    }
  }

  setGlobalPreset(preset: Exclude<RemotePermissionPreset, 'custom'>): void {
    void this.api.updateAdminPermissions({ permission_preset: preset });
  }

  setQueueLimit(limit: number): void {
    void this.api.updateAdminPermissions({ queue_limit_per_guest: limit });
  }

  toggleGlobalPerm(key: RemotePermissionKey, checked: boolean): void {
    const cfg = this.api.adminConfig();
    if (!cfg) return;
    void this.api.updateAdminPermissions({
      permissions: { ...cfg.permissions, [key]: checked },
    });
  }

  setUserPreset(singerId: string, preset: Exclude<RemotePermissionPreset, 'custom'> | null): void {
    const cfg = this.api.adminConfig();
    if (!cfg) return;
    const next = { ...cfg.user_permissions };
    if (preset === null) {
      delete next[singerId];
    } else {
      next[singerId] = { preset, overrides: next[singerId]?.overrides ?? {} };
    }
    void this.api.updateAdminPermissions({ user_permissions: next });
  }

  userPermValue(singerId: string, key: RemotePermissionKey): boolean {
    const cfg = this.api.adminConfig();
    if (!cfg) return false;
    const entry = cfg.user_permissions[singerId];
    if (entry?.overrides && typeof entry.overrides[key] === 'boolean') {
      return entry.overrides[key]!;
    }
    if (entry?.preset === 'co_host') return true;
    if (entry?.preset === 'queue_only') {
      return (
        key === 'queue_add' ||
        key === 'queue_remove_own' ||
        key === 'singer_edit_range' ||
        key === 'singer_edit_profile'
      );
    }
    if (entry?.preset === 'basic') {
      return (
        key === 'queue_add' ||
        key === 'queue_remove_own' ||
        key === 'queue_manage_all' ||
        key === 'queue_reassign' ||
        key === 'playback_skip' ||
        key === 'singer_key' ||
        key === 'singer_guide_vocal' ||
        key === 'singer_tempo' ||
        key === 'singer_timbre' ||
        key === 'singer_edit_range' ||
        key === 'singer_edit_profile' ||
        key === 'mic_mute' ||
        key === 'mic_monitor'
      );
    }
    if (entry?.preset === 'full') {
      return key !== 'party_manage' && key !== 'catalog_edit_metadata';
    }
    return cfg.permissions[key];
  }

  async promoteGuest(singerId: string): Promise<void> {
    if (this.promotingId()) return;
    this.promotingId.set(singerId);
    try {
      await this.api.promoteGuestProfile(singerId);
    } finally {
      this.promotingId.set(null);
    }
  }

  toggleUserPerm(singerId: string, key: RemotePermissionKey, checked: boolean): void {
    const cfg = this.api.adminConfig();
    if (!cfg) return;
    const existing = cfg.user_permissions[singerId];
    const next = {
      ...cfg.user_permissions,
      [singerId]: {
        preset: existing?.preset ?? null,
        overrides: { ...(existing?.overrides ?? {}), [key]: checked },
      },
    };
    void this.api.updateAdminPermissions({ user_permissions: next });
  }

  async lock(): Promise<void> {
    await this.api.lockHost();
    this.api.closeHostSheet();
  }
}
