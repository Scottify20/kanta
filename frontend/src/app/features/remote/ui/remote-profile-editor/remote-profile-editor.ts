import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  LucideCamera,
  LucideCheck,
  LucideSlidersHorizontal,
  LucideTrash2,
  LucideUser,
  LucideX,
} from '@lucide/angular';

import {
  PROFILE_COLOR_PRESETS,
  type VocalCharacter,
} from '../../../../core/party/party-session.models';
import { ColorPicker } from '../../../../shared/ui/color-picker/color-picker';
import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';

const VOICE_CHARACTER_OPTIONS: readonly { value: VocalCharacter; label: string; hint: string }[] = [
  { value: 'auto', label: 'Auto', hint: 'Match song' },
  { value: 'male', label: 'Deep / Low', hint: 'Baritone/Bass feel' },
  { value: 'neutral', label: 'Balanced', hint: 'Natural formant' },
  { value: 'female', label: 'Bright / High', hint: 'Alto/Soprano feel' },
];

async function cropAvatarToDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read image'));
      el.src = objectUrl;
    });
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');

    const minDim = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    const sx = Math.max(0, ((img.naturalWidth || img.width) - minDim) / 2);
    const sy = Math.max(0, ((img.naturalHeight || img.height) - minDim) / 2);
    ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, size, size);
    return canvas.toDataURL('image/jpeg', 0.85);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

@Component({
  selector: 'app-remote-profile-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ColorPicker,
    LucideCamera,
    LucideCheck,
    LucideSlidersHorizontal,
    LucideTrash2,
    LucideUser,
    LucideX,
  ],
  template: `
    @if (api.profileEditorOpen() && api.currentSinger(); as singer) {
      <div class="sheet-backdrop" role="presentation" (click)="close()">
        <section
          class="sheet-surface"
          role="dialog"
          aria-modal="true"
          aria-labelledby="profile-editor-title"
          (click)="$event.stopPropagation()"
        >
          <div class="sheet-handle" aria-hidden="true"></div>

          <header class="sheet-head">
            <div class="head-copy">
              <span class="head-eyebrow">
                <svg lucideUser [size]="13" aria-hidden="true"></svg>
                <span>Singer Profile</span>
              </span>
              <h2 id="profile-editor-title">Edit {{ singer.name }}</h2>
            </div>
            <button
              type="button"
              class="close-btn"
              aria-label="Close profile editor"
              (click)="close()"
            >
              <svg lucideX [size]="18" aria-hidden="true"></svg>
            </button>
          </header>

          <div class="sheet-body">
            <div class="avatar-row">
              <div class="avatar-preview" [style.background]="draftColor()">
                @if (draftAvatar()) {
                  <img [src]="draftAvatar()!" alt="" />
                } @else {
                  <span>{{ avatarInitials() }}</span>
                }
              </div>
              <div class="avatar-actions">
                <input
                  #fileInput
                  type="file"
                  accept="image/*"
                  hidden
                  (change)="onFileSelected($event)"
                />
                <button
                  type="button"
                  class="mini-action-btn"
                  [disabled]="processingPhoto()"
                  (click)="fileInput.click()"
                >
                  <svg lucideCamera [size]="15" aria-hidden="true"></svg>
                  <span>{{ processingPhoto() ? 'Processing...' : draftAvatar() ? 'Change photo' : 'Add photo' }}</span>
                </button>
                @if (draftAvatar()) {
                  <button
                    type="button"
                    class="mini-action-btn is-danger"
                    (click)="draftAvatar.set(null)"
                  >
                    <svg lucideTrash2 [size]="15" aria-hidden="true"></svg>
                    <span>Remove</span>
                  </button>
                }
              </div>
            </div>

            <label class="field-label">
              <span>Display name</span>
              <input
                type="text"
                maxlength="32"
                class="text-input"
                placeholder="Your stage name"
                [value]="draftName()"
                (input)="draftName.set($any($event.target).value)"
              />
            </label>

            <div class="field-group">
              <app-color-picker
                label="Badge color"
                [value]="draftColor()"
                (valueChange)="draftColor.set($event)"
              />
            </div>

            <div class="field-group">
              <span class="group-title">Voice character</span>
              <div class="voice-grid" role="radiogroup" aria-label="Voice character">
                @for (opt of voiceOptions; track opt.value) {
                  <button
                    type="button"
                    class="voice-chip"
                    role="radio"
                    [attr.aria-checked]="draftVoiceCharacter() === opt.value"
                    [class.is-active]="draftVoiceCharacter() === opt.value"
                    (click)="draftVoiceCharacter.set(opt.value)"
                  >
                    <strong>{{ opt.label }}</strong>
                    <small>{{ opt.hint }}</small>
                  </button>
                }
              </div>
            </div>

            @if (api.hasPermission('singer_edit_range')) {
              <button type="button" class="range-jump-btn" (click)="openVocalRange()">
                <svg lucideSlidersHorizontal [size]="16" aria-hidden="true"></svg>
                <span>Vocal range test &amp; comfort notes</span>
              </button>
            }
          </div>

          <footer class="sheet-foot">
            <button type="button" class="ghost-btn" (click)="close()">Cancel</button>
            <button
              type="button"
              class="save-btn"
              [disabled]="saving() || !canSave()"
              (click)="save()"
            >
              <svg lucideCheck [size]="16" aria-hidden="true"></svg>
              <span>{{ saving() ? 'Saving...' : 'Save Profile' }}</span>
            </button>
          </footer>
        </section>
      </div>
    }
  `,
  styles: `
    .sheet-backdrop {
      position: fixed;
      inset: 0;
      z-index: 100;
      display: grid;
      align-items: end;
      padding-bottom: var(--remote-safe-bottom);
      background: rgba(8, 10, 14, 0.72);
    }

    .sheet-surface {
      display: flex;
      flex-direction: column;
      max-height: 92dvh;
      max-width: 34rem;
      width: 100%;
      margin: 0 auto;
      border-radius: 1.5rem 1.5rem 0 0;
      background: var(--liquid-glass-menu);
      backdrop-filter: blur(22px) saturate(160%);
      -webkit-backdrop-filter: blur(22px) saturate(160%);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.14),
        0 -20px 56px rgba(0, 0, 0, 0.58);
      padding-bottom: max(0.9rem, env(safe-area-inset-bottom));
    }

    .sheet-handle {
      width: 2.4rem;
      height: 0.25rem;
      margin: 0.65rem auto 0.2rem;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.22);
      flex: 0 0 auto;
    }

    .sheet-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.45rem 1.2rem 0.75rem;
      flex: 0 0 auto;

      h2 {
        margin: 0.12rem 0 0;
        font-size: 1.12rem;
        font-weight: 760;
        color: #fff;
        letter-spacing: -0.02em;
      }
    }

    .head-eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-size: 0.68rem;
      font-weight: 760;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--remote-accent);
    }

    .close-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 2.75rem;
      height: 2.75rem;
      border: 0;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.09);
      color: #fff;
      cursor: pointer;

      &:active {
        transform: scale(0.94);
      }
    }

    .sheet-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      touch-action: pan-y;
      -webkit-overflow-scrolling: touch;
      display: flex;
      flex-direction: column;
      gap: 1rem;
      padding: 0.25rem 1.2rem 1rem;
    }

    .avatar-row {
      display: flex;
      align-items: center;
      gap: 0.9rem;
      padding: 0.75rem;
      border-radius: 1rem;
      background: rgba(255, 255, 255, 0.05);
    }

    .avatar-preview {
      width: 4rem;
      height: 4rem;
      flex: 0 0 auto;
      border-radius: 999px;
      display: grid;
      place-items: center;
      overflow: hidden;
      font-size: 1.3rem;
      font-weight: 800;
      color: #0b0e14;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.3);

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
    }

    .avatar-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }

    .mini-action-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      min-height: 2.75rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 0.85rem;
      background: rgba(255, 255, 255, 0.1);
      color: #fff;
      font: inherit;
      font-size: 0.84rem;
      font-weight: 640;
      cursor: pointer;

      &:active {
        transform: scale(0.97);
      }

      &:disabled {
        opacity: 0.55;
      }

      &.is-danger {
        color: #fca5a5;
        background: rgba(248, 113, 113, 0.14);
      }
    }

    .field-label,
    .field-group {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }

    .field-label > span,
    .group-title {
      font-size: 0.75rem;
      font-weight: 720;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--remote-muted);
    }

    .text-input {
      width: 100%;
      min-height: 3rem;
      padding: 0 0.9rem;
      border: 0;
      border-radius: 0.9rem;
      background: rgba(255, 255, 255, 0.08);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
      color: #fff;
      font: inherit;
      font-size: 16px;
      outline: none;

      &:focus {
        box-shadow:
          inset 0 0 0 1.5px rgba(246, 201, 69, 0.55),
          0 0 0 3px rgba(246, 201, 69, 0.12);
      }
    }

    .voice-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.5rem;
    }

    .voice-chip {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.12rem;
      min-height: 3.1rem;
      padding: 0.55rem 0.75rem;
      border: 0;
      border-radius: 0.9rem;
      background: rgba(255, 255, 255, 0.07);
      color: rgba(255, 255, 255, 0.88);
      font: inherit;
      text-align: left;
      cursor: pointer;

      strong {
        font-size: 0.85rem;
        font-weight: 680;
      }

      small {
        font-size: 0.71rem;
        color: rgba(255, 255, 255, 0.55);
      }

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;

        small {
          color: rgba(255, 255, 255, 0.76);
        }
      }
    }

    .range-jump-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      min-height: 3rem;
      padding: 0 0.95rem;
      border: 0;
      border-radius: 0.95rem;
      background: rgba(246, 201, 69, 0.14);
      box-shadow: inset 0 1px 0 rgba(246, 201, 69, 0.28);
      color: var(--remote-accent);
      font: inherit;
      font-size: 0.86rem;
      font-weight: 680;
      cursor: pointer;

      &:active {
        transform: scale(0.98);
      }
    }

    .sheet-foot {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: 1fr 1.6fr;
      gap: 0.6rem;
      padding: 0.65rem 1.2rem 0.25rem;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }

    .ghost-btn,
    .save-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.4rem;
      min-height: 3.1rem;
      border: 0;
      border-radius: 1rem;
      font: inherit;
      font-size: 0.92rem;
      font-weight: 720;
      cursor: pointer;

      &:active:not(:disabled) {
        transform: scale(0.98);
      }

      &:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
    }

    .ghost-btn {
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.88);
    }

    .save-btn {
      background: var(--liquid-glass-cta);
      box-shadow: var(--liquid-glass-cta-sheen);
      color: #fff;
    }

    :host-context([data-reduced-glass='true']) .sheet-surface {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      background: rgba(18, 22, 29, 0.97);
    }
  `,
})
export class RemoteProfileEditor {
  readonly api = inject(RemoteApiService);
  private readonly sheetLock = inject(RemoteSheetLockService);

  readonly voiceOptions = VOICE_CHARACTER_OPTIONS;

  readonly draftName = signal('');
  readonly draftColor = signal<string>(PROFILE_COLOR_PRESETS[0]);
  readonly draftAvatar = signal<string | null>(null);
  readonly draftVoiceCharacter = signal<VocalCharacter>('auto');
  readonly processingPhoto = signal(false);
  readonly saving = signal(false);

  readonly avatarInitials = computed(() => {
    const trimmed = this.draftName().trim();
    if (!trimmed) return '?';
    return trimmed
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('');
  });

  readonly canSave = computed(() => this.draftName().trim().length > 0);

  constructor() {
    effect((onCleanup) => {
      const open = this.api.profileEditorOpen();
      const singer = this.api.currentSinger();
      if (!open || !singer) return;

      const release = this.sheetLock.acquire();
      onCleanup(release);

      untracked(() => {
        this.draftName.set(singer.name);
        this.draftColor.set(singer.accentColor || PROFILE_COLOR_PRESETS[0]);
        this.draftAvatar.set(singer.avatar ?? null);
        this.draftVoiceCharacter.set(singer.voiceCharacter ?? 'auto');
      });
    });
  }

  close(): void {
    this.api.closeProfileEditor();
  }

  openVocalRange(): void {
    this.api.closeProfileEditor();
    this.api.openRangeEditor();
  }

  async onFileSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    this.processingPhoto.set(true);
    try {
      const dataUrl = await cropAvatarToDataUrl(file);
      this.draftAvatar.set(dataUrl);
    } catch {
      this.api.showToast('Could not load selected photo', 'error');
    } finally {
      this.processingPhoto.set(false);
    }
  }

  async save(): Promise<void> {
    const singer = this.api.currentSinger();
    const name = this.draftName().trim();
    if (!singer || !name || this.saving()) return;

    this.saving.set(true);
    try {
      const ok = await this.api.updateSingerProfile({
        singer_id: singer.id,
        name,
        accent_color: this.draftColor(),
        avatar: this.draftAvatar(),
        voice_character: this.draftVoiceCharacter(),
      });
      if (ok) {
        this.api.closeProfileEditor();
      }
    } finally {
      this.saving.set(false);
    }
  }
}
