import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import {
  LucideCheck,
  LucideCopy,
  LucideCpu,
  LucideExternalLink,
  LucideFileAudio,
  LucideFolderOpen,
  LucideLayers,
  LucideMusic,
} from '@lucide/angular';

import { Tooltip } from '../../../../shared/directives/tooltip';
import { SettingsService } from '../../../../shared/services/settings.service';
import {
  SongManifest,
  hasKaraokeStems,
  resolveSongMidiMelodyChannels,
} from '../../../../shared/services/songs.service';
import { ToastService } from '../../../../shared/services/toast.service';

interface StemRow {
  name: string;
  ext: string;
  sizeLabel: string | null;
}

@Component({
  selector: 'app-processing-info-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Tooltip,
    LucideCheck,
    LucideCopy,
    LucideCpu,
    LucideExternalLink,
    LucideFileAudio,
    LucideFolderOpen,
    LucideLayers,
    LucideMusic,
  ],
  template: `
    <!-- Separation / Source Provenance -->
    <section class="group">
      <header class="group-head">
        <svg lucideCpu [size]="15" aria-hidden="true"></svg>
        <h3>{{ isMidiOnly() ? 'Source' : 'Processing' }}</h3>
        @if (processedDate(); as date) {
          <span class="meta-pill">{{ date }}</span>
        }
      </header>

      <div class="group-card">
        <div class="stat-grid">
          <div class="stat-tile">
            <small>Mode</small>
            <strong>{{ modeLabel() }}</strong>
          </div>
          <div class="stat-tile">
            <small>{{ isMidiOnly() ? 'Playback' : 'Quality' }}</small>
            <strong>{{ isMidiOnly() ? 'SoundFont' : qualityLabel() }}</strong>
          </div>
          <div class="stat-tile">
            <small>Format</small>
            <strong>{{ formatLabel() }}</strong>
          </div>
          <div class="stat-tile">
            <small>Device</small>
            <strong>{{ isMidiOnly() ? 'Web Audio' : deviceLabel() }}</strong>
          </div>
        </div>

        @if (modelsUsed().length) {
          <div class="models-block">
            <span class="sub-label">{{ isMidiOnly() ? 'Engine' : 'Models used' }}</span>
            <div class="chip-list">
              @for (model of modelsUsed(); track model) {
                <span class="model-chip">{{ model }}</span>
              }
            </div>
          </div>
        }

        <div class="kv-list">
          <div class="kv-row">
            <span>Duration</span>
            <strong>{{ durationLabel() }}</strong>
          </div>
          @if (song().karaoke_code; as code) {
            <div class="kv-row">
              <span>Karaoke code</span>
              <strong>
                #{{ code }}
                @if (song().karaoke_source) {
                  · {{ song().karaoke_source }}
                }
              </strong>
            </div>
          }
          @if (song().language; as lang) {
            <div class="kv-row">
              <span>Language</span>
              <strong>{{ lang }}</strong>
            </div>
          }
          @if (sourceSpecs(); as specs) {
            <div class="kv-row">
              <span>Source audio</span>
              <strong>{{ specs }}</strong>
            </div>
          }
          @if (!isMidiOnly()) {
            <div class="kv-row">
              <span>Original copy</span>
              <strong>{{ song().master ? 'Kept' : 'Not kept' }}</strong>
            </div>
            <div class="kv-row">
              <span>Vocal FX profile</span>
              <strong>{{ song().has_vocal_profile ? 'Analyzed' : 'Not analyzed' }}</strong>
            </div>
          }
          <div class="kv-row">
            <span>Symbolic melody guide</span>
            <strong>{{ melodyGuideLabel() }}</strong>
          </div>
          @if (dateAddedLabel(); as added) {
            <div class="kv-row">
              <span>Added to library</span>
              <strong>{{ added }}</strong>
            </div>
          }
        </div>
      </div>
    </section>

    <!-- Attached MIDI Karaoke Asset -->
    @if (song().has_midi_karaoke) {
      <section class="group">
        <header class="group-head">
          <svg lucideMusic [size]="15" aria-hidden="true"></svg>
          <h3>MIDI Karaoke asset</h3>
          <span class="meta-pill">{{ isMidiOnly() ? 'MIDI-only' : 'Hybrid' }}</span>
        </header>

        <div class="group-card">
          <div class="kv-list">
            <div class="kv-row">
              <span>Vocal channels</span>
              <strong>{{ midiChannelLabel() }}</strong>
            </div>
            <div class="kv-row">
              <span>MIDI duration</span>
              <strong>{{ midiDurationLabel() }}</strong>
            </div>
            <div class="kv-row">
              <span>MIDI lyrics timeline</span>
              <strong>{{ song().midi_lyrics_url ? 'Synced TTML' : 'None' }}</strong>
            </div>
            @if (!isMidiOnly() && song().midi_alignment; as align) {
              <div class="kv-row">
                <span>Audio alignment</span>
                <strong>
                  {{ align.method }} · {{ (align.confidence * 100).toFixed(0) }}%
                  @if (align.semitone_shift) {
                    ({{ align.semitone_shift > 0 ? '+' : '' }}{{ align.semitone_shift }} st)
                  }
                </strong>
              </div>
            }
          </div>
        </div>
      </section>
    }

    <!-- Stems Breakdown (Shown for studio/hybrid songs or when stems exist) -->
    @if (!isMidiOnly() || stems().length > 0) {
      <section class="group">
        <header class="group-head">
          <svg lucideLayers [size]="15" aria-hidden="true"></svg>
          <h3>Stems ({{ stems().length }})</h3>
          @if (totalStemsSize(); as total) {
            <span class="meta-pill">{{ total }}</span>
          }
        </header>

        <div class="group-card">
          @if (stems().length) {
            <ul class="stem-list">
              @for (stem of stems(); track stem.name) {
                <li>
                  <div class="stem-left">
                    <svg lucideFileAudio [size]="15" aria-hidden="true"></svg>
                    <span class="stem-name" [attr.title]="stem.name">{{ stem.name }}</span>
                  </div>
                  <div class="stem-right">
                    @if (stem.sizeLabel) {
                      <span class="stem-size">{{ stem.sizeLabel }}</span>
                    }
                    <span class="ext-pill">{{ stem.ext }}</span>
                  </div>
                </li>
              }
            </ul>
          } @else {
            <p class="empty-note">No stems found in this song folder.</p>
          }
        </div>
      </section>
    }

    <!-- Folder Location -->
    @if (song().path; as folderPath) {
      <section class="group">
        <header class="group-head">
          <svg lucideFolderOpen [size]="15" aria-hidden="true"></svg>
          <h3>Location</h3>
        </header>

        <div class="group-card">
          <div class="path-row">
            <code [attr.title]="folderPath">{{ folderPath }}</code>
            <div class="path-actions">
              <button
                type="button"
                class="path-btn"
                appTooltip="Open song folder in file manager"
                aria-label="Open song folder"
                [disabled]="opening()"
                (click)="openFolder(folderPath)"
              >
                <svg lucideExternalLink [size]="14" aria-hidden="true"></svg>
                <span>{{ opening() ? 'Opening…' : 'Open folder' }}</span>
              </button>
              <button
                type="button"
                class="path-btn"
                appTooltip="Copy folder path"
                aria-label="Copy folder path"
                (click)="copyPath(folderPath)"
              >
                @if (copied()) {
                  <svg lucideCheck [size]="14" aria-hidden="true"></svg>
                  <span>Copied</span>
                } @else {
                  <svg lucideCopy [size]="14" aria-hidden="true"></svg>
                  <span>Copy</span>
                }
              </button>
            </div>
          </div>
        </div>
      </section>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: 1.4rem;
    }

    .group {
      display: grid;
      gap: 0.6rem;
    }

    .group-head {
      display: flex;
      align-items: center;
      gap: 0.48rem;
      padding-inline: 0.25rem;

      > svg {
        color: rgba(255, 255, 255, 0.78);
        flex: none;
      }

      h3 {
        margin: 0;
        color: rgba(255, 255, 255, 0.88);
        font-size: 0.78rem;
        font-weight: 650;
        line-height: 1;
        letter-spacing: 0.045em;
        text-transform: uppercase;
      }
    }

    .meta-pill {
      margin-left: auto;
      padding: 0.16rem 0.58rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.15);
      color: rgba(255, 255, 255, 0.78);
      font-size: 0.7rem;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }

    .group-card {
      display: grid;
      gap: 0.9rem;
      padding: 1.05rem 1.15rem;
      border-radius: 1.15rem;
      background: rgba(255, 255, 255, 0.07);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.15);
    }

    .stat-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 0.5rem;
    }

    .stat-tile {
      display: grid;
      gap: 0.14rem;
      padding: 0.68rem 0.78rem;
      border-radius: 0.88rem;
      background: rgba(255, 255, 255, 0.08);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.15);

      small {
        color: rgba(255, 255, 255, 0.58);
        font-size: 0.69rem;
        font-weight: 550;
      }

      strong {
        color: #fff;
        font-size: 0.85rem;
        font-weight: 650;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .models-block {
      display: grid;
      gap: 0.44rem;
    }

    .sub-label {
      color: rgba(255, 255, 255, 0.62);
      font-size: 0.73rem;
      font-weight: 600;
    }

    .chip-list {
      display: flex;
      flex-wrap: wrap;
      gap: 0.38rem;
    }

    .model-chip {
      padding: 0.24rem 0.66rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16);
      color: rgba(255, 255, 255, 0.9);
      font-size: 0.73rem;
      font-weight: 600;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }

    .kv-list {
      display: grid;
    }

    .kv-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.85rem;
      padding: 0.55rem 0.12rem;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      font-size: 0.83rem;

      &:last-child {
        padding-bottom: 0;
        border-bottom: 0;
      }

      span {
        color: rgba(255, 255, 255, 0.62);
      }

      strong {
        color: rgba(255, 255, 255, 0.94);
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }
    }

    .stem-list {
      display: grid;
      gap: 0.44rem;
      margin: 0;
      padding: 0;
      list-style: none;

      li {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.65rem;
        padding: 0.58rem 0.78rem;
        border-radius: 0.85rem;
        background: rgba(255, 255, 255, 0.08);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
      }
    }

    .stem-left {
      display: flex;
      align-items: center;
      gap: 0.52rem;
      min-width: 0;

      svg {
        flex: none;
        color: rgba(255, 255, 255, 0.76);
      }
    }

    .stem-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: rgba(255, 255, 255, 0.94);
      font-size: 0.82rem;
      font-weight: 550;
    }

    .stem-right {
      display: inline-flex;
      align-items: center;
      gap: 0.48rem;
      flex: none;
    }

    .stem-size {
      color: rgba(255, 255, 255, 0.6);
      font-size: 0.75rem;
      font-variant-numeric: tabular-nums;
    }

    .ext-pill {
      padding: 0.12rem 0.48rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.11);
      color: rgba(255, 255, 255, 0.82);
      font-size: 0.66rem;
      font-weight: 700;
      text-transform: uppercase;
    }

    .path-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;

      code {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
        color: rgba(255, 255, 255, 0.82);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 0.77rem;
        line-height: 1.48;
      }
    }

    .path-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.42rem;
      flex: none;
    }

    .path-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.36rem;
      flex: none;
      height: 2.08rem;
      padding: 0 0.82rem;
      border: 0;
      border-radius: 99rem;
      color: rgba(255, 255, 255, 0.92);
      background: rgba(255, 255, 255, 0.11);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18);
      font: inherit;
      font-size: 0.76rem;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 140ms ease, transform 140ms var(--ease-spring-soft);

      &:hover:not(:disabled) {
        color: #fff;
        background: rgba(255, 255, 255, 0.19);
      }

      &:active:not(:disabled) {
        transform: scale(0.95);
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    }

    .empty-note {
      margin: 0;
      color: rgba(255, 255, 255, 0.6);
      font-size: 0.81rem;
    }

    @media (max-width: 560px) {
      .stat-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }

      .path-row {
        flex-direction: column;
        align-items: flex-start;
      }
    }
  `,
})
export class ProcessingInfoPanel {
  readonly song = input.required<SongManifest>();

  private readonly settingsService = inject(SettingsService);
  private readonly toast = inject(ToastService);
  readonly copied = signal(false);
  readonly opening = signal(false);

  readonly provenance = computed(() => this.song().processing ?? null);
  readonly isMidiOnly = computed(() => this.song().is_midi_only === true);

  readonly modeLabel = computed(() => {
    const s = this.song();
    if (s.is_midi_only || this.provenance()?.mode === 'midi_only') return 'MIDI Karaoke';
    const mode = this.provenance()?.mode;
    const base =
      mode === 'full'
        ? 'Full'
        : mode === 'karaoke'
          ? 'Karaoke (3-Stem)'
          : mode === 'basic'
            ? 'Basic (2-Stem)'
            : hasKaraokeStems(s)
              ? 'Karaoke (3-Stem)'
              : (s.stems?.length ?? 0) > 2
                ? 'Full'
                : 'Basic';
    return s.has_midi_karaoke ? `${base} + MIDI` : base;
  });

  readonly qualityLabel = computed(() => {
    const q = this.provenance()?.separation_quality;
    if (!q) return '—';
    return q.charAt(0).toUpperCase() + q.slice(1);
  });

  readonly formatLabel = computed(() => {
    if (this.isMidiOnly()) return 'MIDI / KAR';
    const prov = this.provenance();
    if (prov?.format) return prov.format.toUpperCase();
    const first = this.song().stems?.[0]?.name ?? '';
    const ext = first.includes('.') ? first.split('.').pop() : '';
    return ext ? ext.toUpperCase() : '—';
  });

  readonly deviceLabel = computed(() => {
    const dev = this.provenance()?.inference_device;
    if (!dev) return '—';
    const labels: Record<string, string> = {
      cuda: 'CUDA',
      directml: 'DirectML',
      mps: 'Metal (MPS)',
      vulkan: 'Vulkan',
      cpu: 'CPU',
    };
    return labels[dev.toLowerCase()] ?? dev.toUpperCase();
  });

  readonly modelsUsed = computed(() => this.provenance()?.models_used ?? []);

  readonly melodyGuideLabel = computed(() => {
    const s = this.song();
    if (!s.has_melody_guide) return 'None';
    if (s.melody_source === 'midi_karaoke_aligned') return 'Aligned from MIDI/KAR';
    if (s.melody_source === 'midi_karaoke') return 'MIDI Native';
    if (s.melody_source === 'midi_upload') return 'Custom MIDI';
    return 'Symbolic MIDI';
  });

  readonly midiChannelLabel = computed(() => {
    const channels = resolveSongMidiMelodyChannels(this.song());
    if (!channels.length) return 'Backing only';
    if (channels.length === 1) return `Channel ${channels[0] + 1}`;
    return `Channels ${channels.map((ch) => ch + 1).join(', ')}`;
  });

  readonly midiDurationLabel = computed(() =>
    this.formatMmSs(this.song().midi_duration_seconds ?? this.song().duration_seconds),
  );

  readonly processedDate = computed(() => {
    const iso = this.provenance()?.processed_at;
    if (!iso) return null;
    const dt = new Date(iso);
    return Number.isNaN(dt.getTime()) ? null : dt.toLocaleDateString();
  });

  readonly dateAddedLabel = computed(() => {
    const raw = this.song().date_added;
    if (raw == null) return null;
    const dt =
      typeof raw === 'number'
        ? new Date(raw > 1e12 ? raw : raw * 1000)
        : new Date(raw);
    return Number.isNaN(dt.getTime()) ? null : dt.toLocaleDateString();
  });

  readonly durationLabel = computed(() => this.formatMmSs(this.song().duration_seconds));

  readonly sourceSpecs = computed(() => {
    const prov = this.provenance();
    const parts: string[] = [];
    if (prov?.source_sample_rate) {
      parts.push(`${(prov.source_sample_rate / 1000).toFixed(1).replace(/\.0$/, '')} kHz`);
    }
    if (prov?.source_bitrate) {
      parts.push(`${Math.round(prov.source_bitrate / 1000)} kbps`);
    }
    return parts.length ? parts.join(' · ') : null;
  });

  readonly stems = computed<StemRow[]>(() => {
    const sizes = this.provenance()?.stem_sizes_bytes ?? {};
    return (this.song().stems ?? []).map((file) => {
      const ext = file.name.includes('.') ? (file.name.split('.').pop() ?? '').toUpperCase() : '';
      const bytes = sizes[file.name];
      return {
        name: file.name,
        ext,
        sizeLabel: typeof bytes === 'number' && bytes > 0 ? this.formatBytes(bytes) : null,
      };
    });
  });

  readonly totalStemsSize = computed(() => {
    const sizes = this.provenance()?.stem_sizes_bytes;
    if (!sizes) return null;
    const sum = Object.values(sizes).reduce((acc, n) => acc + (Number.isFinite(n) ? n : 0), 0);
    return sum > 0 ? this.formatBytes(sum) : null;
  });

  async openFolder(path: string): Promise<void> {
    if (this.opening()) return;
    this.opening.set(true);
    try {
      await this.settingsService.openFolder(path);
    } catch {
      this.toast.error('Could not open the song folder.');
    } finally {
      this.opening.set(false);
    }
  }

  async copyPath(path: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(path);
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 1600);
    } catch {
      this.toast.error('Could not copy path to clipboard.');
    }
  }

  private formatMmSs(sec: number | null | undefined): string {
    if (!sec || !Number.isFinite(sec)) return '—';
    const total = Math.round(sec);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  private formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB'];
    let val = bytes;
    let u = 0;
    while (val >= 1024 && u < units.length - 1) {
      val /= 1024;
      u++;
    }
    return `${val.toFixed(u >= 2 ? 1 : 0)} ${units[u]}`;
  }
}