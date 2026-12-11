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
  LucideCheck,
  LucideCrown,
  LucideLock,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideUser,
  LucideUserPlus,
  LucideUsers,
  LucideX,
} from '@lucide/angular';

import {
  PROFILE_COLOR_PRESETS,
  type ProfileVoiceType,
  type UserProfile,
} from '../../../../core/party/party-session.models';
import { ColorPicker } from '../../../../shared/ui/color-picker/color-picker';
import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';

const VOICE_PRESET_OPTIONS: readonly { value: ProfileVoiceType; label: string }[] = [
  { value: 'Uncalibrated', label: 'Skip range' },
  { value: 'Bass', label: 'Bass' },
  { value: 'Baritone', label: 'Baritone' },
  { value: 'Tenor', label: 'Tenor' },
  { value: 'Alto', label: 'Alto' },
  { value: 'Mezzo-Soprano', label: 'Mezzo' },
  { value: 'Soprano', label: 'Soprano' },
];

@Component({
  selector: 'app-remote-onboarding',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ColorPicker,
    LucideBookmark,
    LucideCheck,
    LucideCrown,
    LucideLock,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideUser,
    LucideUserPlus,
    LucideUsers,
    LucideX,
  ],
  template: `
    <div
      class="sheet-backdrop"
      role="presentation"
      (click)="onBackdropClick()"
    >
      <section
        class="sheet-surface"
        role="dialog"
        aria-modal="true"
        aria-labelledby="remote-join-title"
        (click)="$event.stopPropagation()"
      >
        <div class="sheet-handle" aria-hidden="true"></div>

        <header class="sheet-head">
          <div class="head-copy">
            <h2 id="remote-join-title">
              {{ api.currentSinger() ? 'Switch singer' : 'Who’s singing?' }}
            </h2>
            <p>Pick your profile for personalized Voice Fit badges and queue turns.</p>
          </div>
          @if (api.currentSinger()) {
            <button
              type="button"
              class="close-btn"
              aria-label="Close"
              (click)="api.closeSingerPicker()"
            >
              <svg lucideX [size]="18" aria-hidden="true"></svg>
            </button>
          }
        </header>

        <div class="sheet-body">
          @if (
            api.currentSinger() &&
            (api.hasPermission('singer_edit_profile') || api.hasPermission('singer_edit_range'))
          ) {
            <div class="quick-actions">
              @if (api.hasPermission('singer_edit_profile')) {
                <button type="button" class="quick-action-btn" (click)="openProfileFromSheet()">
                  <svg lucideUser [size]="15" aria-hidden="true"></svg>
                  <span>Edit profile</span>
                </button>
              }
              @if (api.hasPermission('singer_edit_range')) {
                <button type="button" class="quick-action-btn is-accent" (click)="openRangeFromSheet()">
                  <svg lucideSlidersHorizontal [size]="15" aria-hidden="true"></svg>
                  <span>Vocal range</span>
                </button>
              }
            </div>
          }

          @if (availableProfiles().length > 0) {
            <div class="section-label">
              <svg lucideUsers [size]="14" aria-hidden="true"></svg>
              <span>Household &amp; party singers</span>
            </div>

            <div class="profile-grid">
              @for (profile of availableProfiles(); track profile.id) {
                @let isSelected = api.currentSinger()?.id === profile.id;
                @let isLockedHost = api.hostProfileId() === profile.id && !api.hostUnlocked();
                <div class="profile-row">
                  <button
                    type="button"
                    class="profile-tile"
                    [class.is-selected]="isSelected"
                    [class.is-locked]="isLockedHost"
                    [disabled]="submitting() || (isLockedHost && !api.hasHostPin())"
                    (click)="pickProfile(profile)"
                  >
                    <span class="avatar" [style.background]="profile.accentColor">
                      @if (profile.avatar) {
                        <img [src]="profile.avatar" alt="" />
                      } @else {
                        {{ profile.initials || profile.name.slice(0, 1).toUpperCase() }}
                      }
                    </span>
                    <span class="tile-copy">
                      <span class="tile-name-row">
                        <strong>{{ profile.name }}</strong>
                        @if (api.hostProfileId() === profile.id) {
                          <span class="host-tag">
                            <svg lucideCrown [size]="10" aria-hidden="true"></svg>
                            <span>Host</span>
                          </span>
                        }
                      </span>
                      <small>{{ rangeCaption(profile) }}</small>
                    </span>
                    @if (isLockedHost) {
                      <span class="lock-pill">
                        <svg lucideLock [size]="12" aria-hidden="true"></svg>
                        <span>{{ api.hasHostPin() ? 'Enter PIN' : 'Host PC only' }}</span>
                      </span>
                    } @else if (isSelected) {
                      <span class="check-badge" aria-hidden="true">
                        <svg lucideCheck [size]="15"></svg>
                      </span>
                    }
                  </button>

                  @if (profile.isGuest && api.hostUnlocked()) {
                    <button
                      type="button"
                      class="promote-btn"
                      [attr.aria-label]="'Save ' + profile.name + ' as household profile'"
                      [disabled]="promotingId() === profile.id"
                      (click)="promoteGuest(profile)"
                    >
                      <svg lucideBookmark [size]="14" aria-hidden="true"></svg>
                      <span>{{ promotingId() === profile.id ? 'Saving...' : 'Save' }}</span>
                    </button>
                  }
                </div>
              }
            </div>

            <div class="divider"><span>or join as guest</span></div>
          }

          <form class="guest-form" (submit)="submitGuest($event)">
            <label class="field">
              <span class="field-label">
                <svg lucideUserPlus [size]="14" aria-hidden="true"></svg>
                <span>Your name</span>
              </span>
              <input
                type="text"
                maxlength="40"
                autocomplete="given-name"
                placeholder="Enter your name"
                [value]="guestName()"
                (input)="guestName.set($any($event.target).value)"
              />
            </label>

            <div class="field">
              <span class="field-label">
                <svg lucideSparkles [size]="14" aria-hidden="true"></svg>
                <span>Voice type (optional · for Voice Fit)</span>
              </span>
              <div class="voice-chips" role="radiogroup" aria-label="Voice type preset">
                @for (opt of voicePresets; track opt.value) {
                  <button
                    type="button"
                    role="radio"
                    class="voice-chip"
                    [class.is-selected]="guestVoice() === opt.value"
                    [attr.aria-checked]="guestVoice() === opt.value"
                    (click)="guestVoice.set(opt.value)"
                  >
                    {{ opt.label }}
                  </button>
                }
              </div>
            </div>

            <div class="field">
              <app-color-picker
                label="Color"
                [value]="guestColor()"
                (valueChange)="guestColor.set($event)"
              />
            </div>

            <button
              type="submit"
              class="join-btn"
              [disabled]="submitting() || !guestName().trim()"
            >
              <span>{{ submitting() ? 'Joining…' : 'Join party' }}</span>
            </button>
          </form>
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
      background: rgba(5, 8, 12, 0.72);
      animation: sheet-fade 180ms var(--ease-out) both;
    }

    @media (min-width: 560px) {
      .sheet-backdrop {
        align-items: center;
      }
    }

    .sheet-surface {
      width: min(28rem, 100%);
      max-height: min(88dvh, 44rem);
      display: flex;
      flex-direction: column;
      border-radius: 1.5rem;
      overflow: hidden;
      background: var(--remote-chrome);
      backdrop-filter: var(--remote-chrome-blur);
      -webkit-backdrop-filter: var(--remote-chrome-blur);
      box-shadow:
        var(--liquid-glass-sheen),
        0 24px 58px rgba(0, 0, 0, 0.54);
      animation: sheet-rise 240ms var(--ease-spring-soft) both;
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
      padding: 0.9rem 1.2rem 0.75rem;
    }

    .head-copy {
      display: grid;
      gap: 0.2rem;

      h2 {
        margin: 0;
        font-size: 1.15rem;
        font-weight: 700;
        letter-spacing: -0.02em;
      }

      p {
        margin: 0;
        font-size: 0.84rem;
        color: rgba(255, 255, 255, 0.62);
        line-height: 1.4;
      }
    }

    .close-btn {
      display: grid;
      place-items: center;
      width: 3rem;
      height: 3rem;
      margin: -0.35rem -0.35rem 0 0;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.84);
      cursor: pointer;
      flex-shrink: 0;
      transition: transform 140ms var(--ease-out), background-color 150ms ease;

      &:active {
        transform: scale(0.94);
      }
    }

    .sheet-body {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      gap: 1rem;
      padding: 0.25rem 1.2rem 1.25rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      touch-action: pan-y;
      -webkit-overflow-scrolling: touch;
    }

    .section-label,
    .field-label {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      font-size: 0.76rem;
      font-weight: 650;
      letter-spacing: 0.02em;
      text-transform: uppercase;
      color: rgba(255, 255, 255, 0.64);
    }

    .profile-grid {
      display: grid;
      gap: 0.55rem;
    }

    .profile-row {
      display: flex;
      align-items: stretch;
      gap: 0.45rem;
      min-width: 0;
    }

    .profile-tile {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 0.75rem;
      min-height: 3.5rem;
      padding: 0.5rem 0.85rem 0.5rem 0.6rem;
      border: 0;
      border-radius: 1rem;
      background: var(--remote-card);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
      color: #fff;
      font: inherit;
      text-align: left;
      cursor: pointer;
      transition: transform 140ms var(--ease-out), background-color 150ms ease;

      &:active:not(:disabled) {
        transform: scale(0.98);
      }

      &.is-selected {
        background: rgba(111, 211, 227, 0.16);
        box-shadow: inset 0 0 0 1px rgba(111, 211, 227, 0.42);
      }

      &.is-locked {
        opacity: 0.76;
      }

      &:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
    }

    .promote-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.32rem;
      flex-shrink: 0;
      min-height: 3.5rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 1rem;
      background: rgba(251, 191, 36, 0.16);
      box-shadow: inset 0 1px 0 rgba(253, 230, 138, 0.25);
      color: #fde68a;
      font: inherit;
      font-size: 0.78rem;
      font-weight: 700;
      cursor: pointer;

      &:active:not(:disabled) {
        transform: scale(0.96);
      }

      &:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
    }

    .avatar {
      display: grid;
      place-items: center;
      width: 2.5rem;
      height: 2.5rem;
      border-radius: 50%;
      flex-shrink: 0;
      overflow: hidden;
      font-size: 0.88rem;
      font-weight: 700;
      color: #fff;

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
    }

    .tile-copy {
      flex: 1 1 auto;
      min-width: 0;
      display: grid;
      gap: 0.1rem;

      .tile-name-row {
        display: flex;
        align-items: center;
        gap: 0.4rem;
        min-width: 0;
      }

      strong {
        font-size: 0.95rem;
        font-weight: 640;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      small {
        font-size: 0.76rem;
        color: rgba(255, 255, 255, 0.58);
      }
    }

    .host-tag {
      display: inline-flex;
      align-items: center;
      gap: 0.22rem;
      flex-shrink: 0;
      padding: 0.1rem 0.42rem;
      border-radius: 99rem;
      background: rgba(251, 191, 36, 0.18);
      color: #fde68a;
      font-size: 0.64rem;
      font-weight: 700;
      text-transform: uppercase;
    }

    .quick-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }

    .quick-action-btn {
      flex: 1 1 8.5rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      min-height: 2.95rem;
      padding: 0 0.9rem;
      border: 0;
      border-radius: 0.95rem;
      background: rgba(255, 255, 255, 0.09);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
      color: #fff;
      font: inherit;
      font-size: 0.84rem;
      font-weight: 650;
      cursor: pointer;

      &.is-accent {
        background: rgba(111, 211, 227, 0.14);
        box-shadow: inset 0 1px 0 rgba(111, 211, 227, 0.28);
        color: #bff4fc;
      }

      &:active {
        transform: scale(0.97);
      }
    }

    .lock-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      flex-shrink: 0;
      padding: 0.28rem 0.58rem;
      border-radius: 99rem;
      background: rgba(251, 191, 36, 0.14);
      color: #fde68a;
      font-size: 0.7rem;
      font-weight: 700;
      white-space: nowrap;
    }

    .check-badge {
      display: grid;
      place-items: center;
      width: 1.75rem;
      height: 1.75rem;
      border-radius: 50%;
      background: rgba(111, 211, 227, 0.25);
      color: #a9eef8;
      flex-shrink: 0;
    }

    .divider {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      font-size: 0.74rem;
      font-weight: 600;
      color: rgba(255, 255, 255, 0.45);
      text-transform: uppercase;
      letter-spacing: 0.04em;

      &::before,
      &::after {
        content: '';
        flex: 1;
        height: 1px;
        background: rgba(255, 255, 255, 0.1);
      }
    }

    .guest-form {
      display: grid;
      gap: 0.9rem;
    }

    .field {
      display: grid;
      gap: 0.45rem;

      input[type='text'] {
        width: 100%;
        min-height: 3rem;
        padding: 0 0.9rem;
        box-sizing: border-box;
        border: 0;
        border-radius: 0.9rem;
        background: rgba(10, 14, 20, 0.58);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
        color: #fff;
        font-family: inherit;
        font-size: 16px;
      }
    }

    .voice-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }

    .voice-chip {
      min-height: 2.75rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 99rem;
      background: var(--remote-card);
      color: rgba(255, 255, 255, 0.78);
      font: inherit;
      font-size: 0.84rem;
      font-weight: 600;
      cursor: pointer;
      transition: transform 140ms var(--ease-out), background-color 150ms ease, color 150ms ease;

      &:active {
        transform: scale(0.96);
      }

      &.is-selected {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .join-btn {
      width: 100%;
      min-height: 3.25rem;
      border: 0;
      border-radius: 99rem;
      background: var(--liquid-glass-cta);
      box-shadow: var(--liquid-glass-cta-sheen);
      color: #fff;
      font: inherit;
      font-size: 0.96rem;
      font-weight: 680;
      text-shadow: 0 1px 2px rgba(0, 0, 0, 0.28);
      cursor: pointer;
      transition: transform 140ms var(--ease-out), opacity 150ms ease;

      &:active:not(:disabled) {
        transform: scale(0.97);
      }

      &:disabled {
        opacity: 0.45;
        cursor: default;
      }
    }

    @keyframes sheet-fade {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    @keyframes sheet-rise {
      from {
        opacity: 0;
        transform: translate3d(0, 20px, 0) scale(0.97);
      }
      to {
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
      }
    }
  `,
})
export class RemoteOnboarding {
  readonly api = inject(RemoteApiService);
  private readonly sheetLock = inject(RemoteSheetLockService);
  private readonly destroyRef = inject(DestroyRef);

  readonly voicePresets = VOICE_PRESET_OPTIONS;

  readonly guestName = signal('');
  readonly guestVoice = signal<ProfileVoiceType>('Uncalibrated');
  readonly guestColor = signal<string>(PROFILE_COLOR_PRESETS[2]);
  readonly submitting = signal(false);
  readonly promotingId = signal<string | null>(null);

  constructor() {
    const release = this.sheetLock.acquire();
    this.destroyRef.onDestroy(release);
  }

  readonly availableProfiles = computed<UserProfile[]>(() => {
    const merged: UserProfile[] = [];
    const seen = new Set<string>();
    for (const p of [...this.api.savedProfiles(), ...this.api.roster()]) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      merged.push(p);
    }
    return merged;
  });

  rangeCaption(profile: UserProfile): string {
    if (profile.minNote && profile.maxNote) {
      return `${profile.voiceType} · ${profile.minNote}–${profile.maxNote}`;
    }
    if (profile.voiceType && profile.voiceType !== 'Uncalibrated') {
      return profile.voiceType;
    }
    return profile.isGuest ? 'Session guest' : 'Household singer';
  }

  onBackdropClick(): void {
    if (this.api.currentSinger()) {
      this.api.closeSingerPicker();
    }
  }

  openRangeFromSheet(): void {
    this.api.closeSingerPicker();
    this.api.openRangeEditor();
  }

  openProfileFromSheet(): void {
    this.api.closeSingerPicker();
    this.api.openProfileEditor();
  }

  async pickProfile(profile: UserProfile): Promise<void> {
    if (this.submitting()) return;
    if (this.api.hostProfileId() === profile.id && !this.api.hostUnlocked()) {
      if (this.api.hasHostPin()) {
        this.api.closeSingerPicker();
        this.api.openHostSheet();
        this.api.showToast('Unlock Host Mode with the PIN to sign in as the Host.', 'info');
      } else {
        this.api.showToast('Host profile can only be used on the Host PC.', 'info');
      }
      return;
    }
    this.submitting.set(true);
    try {
      await this.api.joinAsProfile(profile.id);
    } finally {
      this.submitting.set(false);
    }
  }

  async promoteGuest(profile: UserProfile): Promise<void> {
    if (!profile.isGuest || !this.api.hostUnlocked() || this.promotingId()) return;
    this.promotingId.set(profile.id);
    try {
      await this.api.promoteGuestProfile(profile.id);
    } finally {
      this.promotingId.set(null);
    }
  }

  async submitGuest(event: Event): Promise<void> {
    event.preventDefault();
    const name = this.guestName().trim();
    if (!name || this.submitting()) return;
    this.submitting.set(true);
    try {
      await this.api.joinAsGuest(name, this.guestVoice(), this.guestColor());
    } finally {
      this.submitting.set(false);
    }
  }
}
