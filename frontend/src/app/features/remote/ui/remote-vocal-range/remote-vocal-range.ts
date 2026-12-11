import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  LucideCheck,
  LucidePlay,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideVolume2,
  LucideVolumeX,
  LucideX,
} from '@lucide/angular';
import { ProfileVoiceType } from '../../../../core/party/party-session.models';
import {
  VOCAL_PROFILE_PRESETS,
  classifyVocalRange,
  deriveComfortBounds,
  hzToMidi,
  midiToHz,
  midiToNote,
  noteToMidi,
} from '../../../../core/party/vocal-classification';
import { VocalRangeAudioCue } from '../../../../shared/modals/vocal-range-modal/vocal-range-audio';
import { NoteSelector } from '../../../../shared/ui/note-selector/note-selector';
import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';

type RangeModalTab = 'manual' | 'presets';
type ManualFocusGroup = 'full' | 'comfort';

const MIN_MIDI = 33; // A1
const MAX_MIDI = 91; // G6

@Component({
  selector: 'app-remote-vocal-range',
  standalone: true,
  imports: [
    NoteSelector,
    LucideCheck,
    LucidePlay,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideVolume2,
    LucideVolumeX,
    LucideX,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (api.rangeEditorOpen() && api.currentSinger(); as singer) {
      <div
        class="sheet-backdrop"
        animate.enter="rsheet-enter"
        animate.leave="rsheet-leave"
        role="presentation"
        (click)="onBackdropClick($event)"
      >
        <section
          class="sheet-surface"
          role="dialog"
          aria-modal="true"
          aria-labelledby="remote-range-title"
          (click)="$event.stopPropagation()"
        >
          <div class="sheet-handle" aria-hidden="true"></div>

          <header class="sheet-head">
            <div class="head-copy">
              <span class="eyebrow">Vocal Profile</span>
              <h2 id="remote-range-title">{{ singer.name }} · Range &amp; Comfort</h2>
            </div>
            <div class="head-actions">
              <button
                type="button"
                class="icon-btn"
                [attr.aria-label]="audioMuted() ? 'Unmute piano guide tones' : 'Mute piano guide tones'"
                (click)="toggleAudioMute()"
              >
                @if (audioMuted()) {
                  <svg lucideVolumeX [size]="18" aria-hidden="true"></svg>
                } @else {
                  <svg lucideVolume2 [size]="18" aria-hidden="true"></svg>
                }
              </button>
              <button
                type="button"
                class="icon-btn"
                aria-label="Close vocal range editor"
                (click)="close()"
              >
                <svg lucideX [size]="18" aria-hidden="true"></svg>
              </button>
            </div>
          </header>

          <div class="mode-tabs" role="tablist" aria-label="Range editor mode">
            <button
              type="button"
              role="tab"
              class="mode-tab"
              [class.is-active]="tab() === 'manual'"
              [attr.aria-selected]="tab() === 'manual'"
              (click)="switchTab('manual')"
            >
              <svg lucideSlidersHorizontal [size]="14" aria-hidden="true"></svg>
              <span>Notes &amp; Comfort</span>
            </button>
            <button
              type="button"
              role="tab"
              class="mode-tab"
              [class.is-active]="tab() === 'presets'"
              [attr.aria-selected]="tab() === 'presets'"
              (click)="switchTab('presets')"
            >
              <svg lucideSparkles [size]="14" aria-hidden="true"></svg>
              <span>Voice Presets</span>
            </button>
          </div>

          <div class="sheet-body">
            <!-- Summary & Audio Preview -->
            <div class="preview-card">
              <div class="preview-top">
                <span class="voice-pill">{{ previewVoiceType() }}</span>
                <span class="span-readout tabular">{{ spanLabel() }}</span>
              </div>
              <div class="preview-ranges tabular">
                <span>Full: <strong>{{ minNote() }} – {{ maxNote() }}</strong></span>
                <span>Comfort: <strong>{{ tessMinNote() }} – {{ tessMaxNote() }}</strong></span>
              </div>
              <button type="button" class="preview-play-btn" (click)="previewRange()">
                <svg lucidePlay [size]="13" aria-hidden="true"></svg>
                <span>Preview notes</span>
              </button>
            </div>

            @if (tab() === 'manual') {
              <div class="manual-subtabs" role="tablist" aria-label="Note group">
                <button
                  type="button"
                  role="tab"
                  class="subtab-btn"
                  [class.is-active]="manualGroup() === 'full'"
                  [attr.aria-selected]="manualGroup() === 'full'"
                  (click)="manualGroup.set('full')"
                >
                  Full Range
                </button>
                <button
                  type="button"
                  role="tab"
                  class="subtab-btn"
                  [class.is-active]="manualGroup() === 'comfort'"
                  [attr.aria-selected]="manualGroup() === 'comfort'"
                  (click)="manualGroup.set('comfort')"
                >
                  Comfort Zone
                </button>
              </div>

              @if (manualGroup() === 'full') {
                <div class="note-selectors-stack">
                  <app-note-selector
                    label="Lowest Note"
                    [midi]="minMidi()"
                    [minMidi]="minBound"
                    [maxMidi]="maxMidi() - 4"
                    (midiChange)="onManualMinChange($event)"
                  />
                  <app-note-selector
                    label="Highest Note"
                    [midi]="maxMidi()"
                    [minMidi]="minMidi() + 4"
                    [maxMidi]="maxBound"
                    (midiChange)="onManualMaxChange($event)"
                  />
                </div>
              } @else {
                <div class="comfort-bar">
                  <small>Effortless middle notes used for Best Fit &amp; Auto-Key.</small>
                  <button type="button" class="auto-btn" (click)="autoEstimateComfort()">
                    <svg lucideSparkles [size]="13" aria-hidden="true"></svg>
                    <span>Auto</span>
                  </button>
                </div>
                <div class="note-selectors-stack">
                  <app-note-selector
                    label="Comfort Low"
                    [midi]="tessMinMidi()"
                    [minMidi]="minMidi()"
                    [maxMidi]="tessMaxMidi() - 1"
                    (midiChange)="onManualTessMinChange($event)"
                  />
                  <app-note-selector
                    label="Comfort High"
                    [midi]="tessMaxMidi()"
                    [minMidi]="tessMinMidi() + 1"
                    [maxMidi]="maxMidi()"
                    (midiChange)="onManualTessMaxChange($event)"
                  />
                </div>
              }
            } @else {
              <!-- Voice Type Presets -->
              <div class="presets-grid">
                @for (p of voicePresets; track p.voiceType) {
                  <button
                    type="button"
                    class="preset-tile"
                    [class.is-active]="previewVoiceType() === p.voiceType"
                    (click)="applyPreset(p.voiceType)"
                  >
                    <strong>{{ p.voiceType }}</strong>
                    <small class="tabular">{{ p.minNote }} – {{ p.maxNote }}</small>
                  </button>
                }
              </div>
            }

            <button type="button" class="save-btn" [disabled]="saving()" (click)="save()">
              <svg lucideCheck [size]="18" aria-hidden="true"></svg>
              <span>{{ saving() ? 'Saving…' : 'Save vocal range' }}</span>
            </button>
          </div>
        </section>
      </div>
    }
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
      background: rgba(5, 8, 12, 0.76);
    }

    @media (min-width: 560px) {
      .sheet-backdrop {
        align-items: center;
      }
    }

    .sheet-surface {
      width: min(30rem, 100%);
      max-height: min(90dvh, 48rem);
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
      margin: 0.58rem auto 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.24);
      flex-shrink: 0;
    }

    .sheet-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.85rem 1.15rem 0.6rem;
      flex-shrink: 0;
    }

    .eyebrow {
      font-size: 0.68rem;
      font-weight: 750;
      letter-spacing: 0.07em;
      text-transform: uppercase;
      color: #a9eef8;
    }

    .head-copy {
      min-width: 0;

      h2 {
        margin: 0.14rem 0 0;
        font-size: 1.08rem;
        font-weight: 700;
      }
    }

    .head-actions {
      display: inline-flex;
      gap: 0.4rem;
      flex-shrink: 0;
    }

    .icon-btn {
      display: grid;
      place-items: center;
      width: 2.75rem;
      height: 2.75rem;
      border: 0;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.09);
      color: #fff;
      cursor: pointer;

      &:active {
        transform: scale(0.95);
      }
    }

    .mode-tabs {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.36rem;
      padding: 0 1.15rem 0.65rem;
      flex-shrink: 0;
    }

    .mode-tab {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.36rem;
      min-height: 2.65rem;
      padding: 0 0.65rem;
      border: 0;
      border-radius: 0.85rem;
      background: rgba(255, 255, 255, 0.06);
      color: rgba(255, 255, 255, 0.68);
      font: inherit;
      font-size: 0.8rem;
      font-weight: 630;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .sheet-body {
      display: flex;
      flex-direction: column;
      gap: 0.9rem;
      padding: 0.15rem 1.15rem 1.25rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      touch-action: pan-y;
      min-height: 0;

      > * {
        flex: 0 0 auto;
      }
    }

    .preview-card {
      display: grid;
      gap: 0.42rem;
      padding: 0.82rem 0.92rem;
      border-radius: 1rem;
      background: rgba(111, 211, 227, 0.12);
      box-shadow: inset 0 1px 0 rgba(111, 211, 227, 0.28);
    }

    .preview-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }

    .voice-pill {
      padding: 0.16rem 0.6rem;
      border-radius: 99rem;
      background: rgba(111, 211, 227, 0.22);
      color: #bff4fc;
      font-size: 0.76rem;
      font-weight: 700;
    }

    .span-readout {
      font-size: 0.76rem;
      color: rgba(255, 255, 255, 0.7);
    }

    .preview-ranges {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem 1rem;
      font-size: 0.82rem;
      color: rgba(255, 255, 255, 0.86);
    }

    .preview-play-btn {
      justify-self: start;
      display: inline-flex;
      align-items: center;
      gap: 0.38rem;
      min-height: 2.3rem;
      padding: 0 0.78rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.12);
      color: #fff;
      font: inherit;
      font-size: 0.76rem;
      font-weight: 620;
      cursor: pointer;
    }

    .manual-subtabs {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0.4rem;
    }

    .subtab-btn {
      min-height: 2.65rem;
      padding: 0 0.6rem;
      border: 0;
      border-radius: 0.85rem;
      background: rgba(255, 255, 255, 0.065);
      color: rgba(255, 255, 255, 0.74);
      font: inherit;
      font-size: 0.78rem;
      font-weight: 620;
      cursor: pointer;

      &.is-active {
        background: rgba(255, 255, 255, 0.18);
        color: #fff;
      }
    }

    .note-selectors-stack {
      display: grid;
      gap: 0.7rem;
    }

    .comfort-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;

      small {
        font-size: 0.76rem;
        color: rgba(255, 255, 255, 0.56);
      }
    }

    .auto-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      min-height: 2.25rem;
      padding: 0 0.7rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      color: #a9eef8;
      font: inherit;
      font-size: 0.74rem;
      font-weight: 640;
      flex-shrink: 0;
      cursor: pointer;
    }

    .presets-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.55rem;
    }

    .preset-tile {
      display: grid;
      gap: 0.16rem;
      padding: 0.8rem 0.9rem;
      border: 0;
      border-radius: 1rem;
      background: var(--remote-card);
      color: #fff;
      font: inherit;
      text-align: left;
      cursor: pointer;

      strong {
        font-size: 0.92rem;
        font-weight: 660;
      }

      small {
        font-size: 0.76rem;
        color: rgba(255, 255, 255, 0.58);
      }

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
      }
    }

    .save-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      min-height: 3.15rem;
      border: 0;
      border-radius: 99rem;
      background: var(--liquid-glass-cta);
      box-shadow: var(--liquid-glass-cta-sheen);
      color: #fff;
      font: inherit;
      font-size: 0.94rem;
      font-weight: 680;
      cursor: pointer;

      &:disabled {
        opacity: 0.5;
      }
    }
  `,
})
export class RemoteVocalRange {
  readonly api = inject(RemoteApiService);
  private readonly scrollLock = inject(RemoteSheetLockService);
  private readonly destroyRef = inject(DestroyRef);

  readonly minBound = MIN_MIDI;
  readonly maxBound = MAX_MIDI;
  readonly voicePresets = VOCAL_PROFILE_PRESETS;

  readonly tab = signal<RangeModalTab>('manual');
  readonly manualGroup = signal<ManualFocusGroup>('full');
  readonly audioMuted = signal(false);

  readonly minMidi = signal(48); // C3
  readonly maxMidi = signal(69); // A4
  readonly tessMinMidi = signal(52); // E3
  readonly tessMaxMidi = signal(65); // F4
  readonly saving = signal(false);

  readonly minNote = computed(() => midiToNote(this.minMidi()));
  readonly maxNote = computed(() => midiToNote(this.maxMidi()));
  readonly tessMinNote = computed(() => midiToNote(this.tessMinMidi()));
  readonly tessMaxNote = computed(() => midiToNote(this.tessMaxMidi()));

  readonly previewVoiceType = computed(() =>
    classifyVocalRange(
      this.minMidi(),
      this.maxMidi(),
      this.tessMinMidi(),
      this.tessMaxMidi(),
    ),
  );

  readonly spanLabel = computed(() => {
    const semis = Math.max(0, this.maxMidi() - this.minMidi());
    const oct = (semis / 12).toFixed(1);
    return `${semis} st · ${oct} oct · ${Math.round(midiToHz(this.minMidi()))}–${Math.round(midiToHz(this.maxMidi()))} Hz`;
  });

  private readonly audioCue = new VocalRangeAudioCue();
  private releaseLock: (() => void) | null = null;

  constructor() {
    effect(() => {
      const open = this.api.rangeEditorOpen();
      const singer = this.api.currentSinger();
      untracked(() => {
        if (open) {
          if (!this.releaseLock) this.releaseLock = this.scrollLock.acquire();
          if (singer) {
            const parsedMin =
              (singer.minNote ? noteToMidi(singer.minNote) : null) ??
              (singer.minHz ? Math.round(hzToMidi(singer.minHz)) : null) ??
              48;
            const parsedMax =
              (singer.maxNote ? noteToMidi(singer.maxNote) : null) ??
              (singer.maxHz ? Math.round(hzToMidi(singer.maxHz)) : null) ??
              69;
            const cMin = Math.max(MIN_MIDI, Math.min(MAX_MIDI - 4, parsedMin));
            const cMax = Math.max(cMin + 4, Math.min(MAX_MIDI, parsedMax));
            this.minMidi.set(cMin);
            this.maxMidi.set(cMax);

            const est = deriveComfortBounds(cMin, cMax);
            const tMin = singer.tessituraMinHz ? Math.round(hzToMidi(singer.tessituraMinHz)) : est.comfortLow;
            const tMax = singer.tessituraMaxHz ? Math.round(hzToMidi(singer.tessituraMaxHz)) : est.comfortHigh;
            const safeTMin = Math.max(cMin, Math.min(cMax - 1, tMin));
            const safeTMax = Math.max(safeTMin + 1, Math.min(cMax, tMax));
            this.tessMinMidi.set(safeTMin);
            this.tessMaxMidi.set(safeTMax);
          }
        } else {
          this.audioCue.stopAll();
          if (this.releaseLock) {
            this.releaseLock();
            this.releaseLock = null;
          }
        }
      });
    });

    this.destroyRef.onDestroy(() => {
      this.audioCue.dispose();
      if (this.releaseLock) {
        this.releaseLock();
        this.releaseLock = null;
      }
    });
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      this.close();
    }
  }

  close(): void {
    this.audioCue.stopAll();
    this.api.rangeEditorOpen.set(false);
  }

  switchTab(next: RangeModalTab): void {
    this.tab.set(next);
  }

  toggleAudioMute(): void {
    const next = !this.audioMuted();
    this.audioMuted.set(next);
    this.audioCue.setMuted(next);
  }

  previewRange(): void {
    const mid = Math.round((this.tessMinMidi() + this.tessMaxMidi()) / 2);
    this.audioCue.playRangePreview(this.minMidi(), mid, this.maxMidi());
  }

  onManualMinChange(midi: number): void {
    const clamped = Math.max(MIN_MIDI, Math.min(this.maxMidi() - 4, midi));
    this.minMidi.set(clamped);
    this.clampComfort();
    this.audioCue.playGuideNote(clamped, 0.55);
  }

  onManualMaxChange(midi: number): void {
    const clamped = Math.max(this.minMidi() + 4, Math.min(MAX_MIDI, midi));
    this.maxMidi.set(clamped);
    this.clampComfort();
    this.audioCue.playGuideNote(clamped, 0.55);
  }

  onManualTessMinChange(midi: number): void {
    const clamped = Math.max(this.minMidi(), Math.min(this.tessMaxMidi() - 1, midi));
    this.tessMinMidi.set(clamped);
    this.audioCue.playGuideNote(clamped, 0.55);
  }

  onManualTessMaxChange(midi: number): void {
    const clamped = Math.max(this.tessMinMidi() + 1, Math.min(this.maxMidi(), midi));
    this.tessMaxMidi.set(clamped);
    this.audioCue.playGuideNote(clamped, 0.55);
  }

  autoEstimateComfort(): void {
    const est = deriveComfortBounds(this.minMidi(), this.maxMidi());
    this.tessMinMidi.set(est.comfortLow);
    this.tessMaxMidi.set(est.comfortHigh);
  }

  applyPreset(voiceType: ProfileVoiceType): void {
    const preset = this.voicePresets.find((p) => p.voiceType === voiceType);
    if (!preset) return;
    const minM = (preset.minNote ? noteToMidi(preset.minNote) : null) ?? 48;
    const maxM = (preset.maxNote ? noteToMidi(preset.maxNote) : null) ?? 69;
    this.minMidi.set(Math.max(MIN_MIDI, minM));
    this.maxMidi.set(Math.min(MAX_MIDI, maxM));
    const tLow = preset.tessituraMinHz ? Math.round(hzToMidi(preset.tessituraMinHz)) : null;
    const tHigh = preset.tessituraMaxHz ? Math.round(hzToMidi(preset.tessituraMaxHz)) : null;
    if (tLow !== null && tHigh !== null) {
      this.tessMinMidi.set(tLow);
      this.tessMaxMidi.set(tHigh);
      this.clampComfort();
    } else {
      this.autoEstimateComfort();
    }
    this.previewRange();
  }

  private clampComfort(): void {
    const lo = Math.max(this.minMidi(), Math.min(this.maxMidi() - 1, this.tessMinMidi()));
    const hi = Math.max(lo + 1, Math.min(this.maxMidi(), this.tessMaxMidi()));
    this.tessMinMidi.set(lo);
    this.tessMaxMidi.set(hi);
  }

  async save(): Promise<void> {
    const singer = this.api.currentSinger();
    if (!singer || this.saving()) return;
    this.saving.set(true);
    const ok = await this.api.updateVocalRange({
      singer_id: singer.id,
      min_note: this.minNote(),
      max_note: this.maxNote(),
      tessitura_min_note: this.tessMinNote(),
      tessitura_max_note: this.tessMaxNote(),
    });
    this.saving.set(false);
    if (ok) {
      this.close();
    }
  }
}
