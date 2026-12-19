import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  NgZone,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  LucideChevronDown,
  LucideDisc3,
  LucideHeadphones,
  LucideLanguages,
  LucideLock,
  LucideMic,
  LucideMicOff,
  LucideMinus,
  LucideMusic,
  LucidePause,
  LucidePlay,
  LucidePlus,
  LucideRotateCcw,
  LucideSkipBack,
  LucideSkipForward,
  LucideSlidersHorizontal,
  LucideSparkles,
  LucideUser,
  LucideUsers,
  LucideVolume2,
  LucideVolumeX,
} from '@lucide/angular';

import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteHapticsService } from '../../data-access/remote-haptics.service';
import { RemotePlaybackAction } from '../../data-access/remote.models';
import {
  formatDuration,
  interpolatePlaybackSeconds,
} from '../../data-access/remote-voice-fit.util';

const TIMBRE_MODES = [
  { id: 'match', label: 'Match' },
  { id: 'original', label: 'Original' },
  { id: 'deeper', label: 'Deeper' },
  { id: 'brighter', label: 'Brighter' },
] as const;

const POCKET_PRESETS = [
  { label: 'Off', depth: 0 },
  { label: 'Subtle', depth: 0.35 },
  { label: 'Clear', depth: 0.65 },
  { label: 'Stage', depth: 1.0 },
] as const;

const VOICE_FX_PRESETS = [
  { id: 'auto', label: 'Song Auto' },
  { id: 'studio', label: 'Studio' },
  { id: 'hall', label: 'Concert' },
  { id: 'intimate', label: 'Warm' },
  { id: 'dry', label: 'Dry' },
] as const;

const LYRICS_COLOR_MODES = [
  { id: 'white', label: 'White' },
  { id: 'automatic', label: 'Album' },
  { id: 'singer', label: 'Singer' },
  { id: 'custom', label: 'Custom' },
] as const;

const PITCH_GUIDE_MODES = [
  { id: 'off', label: 'Off' },
  { id: 'ribbon', label: 'Ribbon' },
  { id: 'dot', label: 'Dot' },
  { id: 'practice', label: 'Practice' },
] as const;

const GUIDE_PREF_STORAGE_KEY = 'kanta.remote.guidePref';

function readGuidePref(): 'vocals' | 'melody' {
  try {
    return globalThis.localStorage?.getItem(GUIDE_PREF_STORAGE_KEY) === 'melody'
      ? 'melody'
      : 'vocals';
  } catch {
    return 'vocals';
  }
}

@Component({
  selector: 'app-remote-controls',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    LucideChevronDown,
    LucideDisc3,
    LucideHeadphones,
    LucideLanguages,
    LucideLock,
    LucideMic,
    LucideMicOff,
    LucideMinus,
    LucideMusic,
    LucidePause,
    LucidePlay,
    LucidePlus,
    LucideRotateCcw,
    LucideSkipBack,
    LucideSkipForward,
    LucideSlidersHorizontal,
    LucideSparkles,
    LucideUser,
    LucideUsers,
    LucideVolume2,
    LucideVolumeX,
  ],
  template: `
    <section class="controls-view" aria-label="Now Playing and Remote Controls">
      @if (api.nowPlaying(); as np) {
        <article class="now-card">
          <div class="hero-row">
            <div class="hero-art">
              @if (heroCoverUrl(); as cover) {
                <img [src]="cover" alt="" width="96" height="96" decoding="async" />
              } @else {
                <span class="hero-art-fallback" aria-hidden="true">
                  <svg lucideDisc3 [size]="34"></svg>
                </span>
              }
            </div>

            <div class="hero-copy">
              <div class="hero-eyebrow-row">
                <span class="status-eyebrow">
                  @if (np.display_title) {
                    {{ np.is_playing ? 'Now playing' : 'Paused' }}
                  } @else if (idleFirstQueued()) {
                    Ready in queue
                  } @else {
                    Stage idle
                  }
                </span>

                <div class="hero-eyebrow-right">
                  @if (songConfigBadge(); as cfgTag) {
                    <span class="cfg-mode-tag">{{ cfgTag }}</span>
                  }
                  @if (np.display_title && np.can_switch_playback_mode) {
                    <div class="source-switch" role="group" aria-label="Playback source">
                      <button
                        type="button"
                        class="src-btn"
                        [class.is-active]="np.playback_mode === 'audio'"
                        [disabled]="!api.hasPermission('singer_guide_vocal')"
                        (click)="trigger('playback_mode_set', { mode: 'audio' })"
                      >
                        Original
                      </button>
                      <button
                        type="button"
                        class="src-btn"
                        [class.is-active]="np.playback_mode === 'midi'"
                        [disabled]="!api.hasPermission('singer_guide_vocal')"
                        (click)="trigger('playback_mode_set', { mode: 'midi' })"
                      >
                        MIDI
                      </button>
                    </div>
                  } @else if (np.display_title && np.playback_mode === 'midi') {
                    <span class="midi-mode-tag">MIDI</span>
                  }
                </div>
              </div>

              <h2 class="hero-title">
                {{ np.display_title || idleFirstQueued()?.title || 'No song loaded' }}
              </h2>
              <p class="hero-artist">
                {{
                  np.display_artist ||
                    idleFirstQueued()?.artist ||
                    'Queue a song from Browse to get started'
                }}
              </p>

              @if (np.singer_names.length > 0) {
                <div class="singer-chips">
                  @for (name of np.singer_names; track name) {
                    <span class="singer-chip">{{ name }}</span>
                  }
                </div>
              } @else if (idleFirstQueued(); as queued) {
                @if (queued.primary_singer || queued.secondary_singer) {
                  <div class="singer-chips">
                    @if (queued.primary_singer; as ps) {
                      <span class="singer-chip">{{ ps.name }}</span>
                    }
                    @if (queued.secondary_singer; as ss) {
                      <span class="singer-chip">{{ ss.name }}</span>
                    }
                  </div>
                }
              }
            </div>
          </div>

          <!-- Progress Bar / Interactive Scrubber + Inline Timings -->
          <div class="progress-block is-inline">
            <span class="time-edge tabular">{{ formatDur(liveSeconds()) }}</span>
            @if (api.hasPermission('playback_seek') && np.duration_seconds > 0 && np.display_title) {
              <input
                type="range"
                class="scrub-slider"
                min="0"
                [max]="np.duration_seconds"
                step="1"
                [value]="Math.floor(liveSeconds())"
                aria-label="Seek playback position"
                (change)="onSeek($any($event.target).value)"
              />
            } @else {
              <div class="progress-track" aria-hidden="true">
                <div
                  class="progress-fill"
                  [style.transform]="'scaleX(' + progressRatio() + ')'"
                ></div>
              </div>
            }
            <span class="time-edge is-end tabular">{{ formatDur(np.duration_seconds) }}</span>
          </div>
        </article>

        @if (!hasAnyControl()) {
          <div class="locked-card" role="status">
            <span class="locked-icon" aria-hidden="true">
              <svg lucideLock [size]="18"></svg>
            </span>
            <div class="locked-copy">
              <strong>Queue-only mode</strong>
              <p>
                Playback controls are locked by the host. You can still browse, search, and manage
                your own queued songs.
              </p>
              @if (api.hasPermission('singer_edit_range') && api.currentSinger()) {
                <button type="button" class="inline-range-btn" (click)="api.openRangeEditor()">
                  <svg lucideSlidersHorizontal [size]="14" aria-hidden="true"></svg>
                  <span>Edit my vocal range</span>
                </button>
              }
            </div>
          </div>
        } @else {
          <!-- Core Simple Controls (Always Clean & Immediate) -->
          @if (hasCoreDeck()) {
            <div class="deck-card">
              @if (api.hasPermission('playback_play_pause') || api.hasPermission('playback_skip')) {
                <div class="transport-row" [class.has-prev]="api.hasPermission('playback_skip') && np.has_previous">
                  @if (api.hasPermission('playback_skip') && np.has_previous) {
                    <button
                      type="button"
                      class="transport-btn is-icon"
                      aria-label="Previous song"
                      (click)="trigger('previous')"
                    >
                      <svg lucideSkipBack [size]="21" aria-hidden="true"></svg>
                    </button>
                  }

                  @if (api.hasPermission('playback_play_pause')) {
                    <button
                      type="button"
                      class="transport-btn is-primary"
                      [disabled]="!np.display_title && !idleFirstQueued()"
                      [attr.aria-label]="
                        np.is_playing
                          ? 'Pause playback'
                          : !np.display_title && idleFirstQueued()
                            ? 'Play first queued song'
                            : 'Play'
                      "
                      (click)="trigger('play_pause')"
                    >
                      @if (np.is_playing) {
                        <svg lucidePause [size]="24" aria-hidden="true"></svg>
                        <span>Pause</span>
                      } @else {
                        <svg lucidePlay [size]="24" aria-hidden="true"></svg>
                        <span>{{ !np.display_title && idleFirstQueued() ? 'Play queue' : 'Play' }}</span>
                      }
                    </button>
                  }

                  @if (api.hasPermission('playback_skip')) {
                    <button
                      type="button"
                      class="transport-btn"
                      [disabled]="!np.has_next"
                      aria-label="Skip to next song"
                      (click)="trigger('skip')"
                    >
                      <svg lucideSkipForward [size]="22" aria-hidden="true"></svg>
                      <span>Skip</span>
                    </button>
                  }
                </div>
              }

              @if (api.hasPermission('singer_key')) {
                <div class="key-row">
                  <div class="key-label">
                    <div class="key-title-line">
                      <span>Key shift</span>
                      <button
                        type="button"
                        class="auto-key-pill"
                        [class.is-active]="api.autoAdjustKey()"
                        [attr.aria-pressed]="api.autoAdjustKey()"
                        (click)="trigger('party_auto_key_toggle')"
                      >
                        Auto-Key {{ api.autoAdjustKey() ? 'On' : 'Off' }}
                      </button>
                    </div>
                    <small>{{ singerScopeLabel() }}</small>
                  </div>
                  <div class="key-stepper">
                    <button
                      type="button"
                      class="step-btn"
                      [disabled]="np.semitone_shift <= -6"
                      aria-label="Lower key by 1 semitone"
                      (click)="trigger('key_down')"
                    >
                      <svg lucideMinus [size]="18" aria-hidden="true"></svg>
                    </button>

                    <button
                      type="button"
                      class="key-readout tabular"
                      [class.is-shifted]="np.semitone_shift !== 0"
                      [disabled]="np.semitone_shift === 0"
                      aria-label="Reset key to original"
                      (click)="trigger('key_reset')"
                    >
                      <span>{{ keyLabel() }}</span>
                      @if (np.semitone_shift !== 0) {
                        <svg lucideRotateCcw [size]="12" aria-hidden="true"></svg>
                      }
                    </button>

                    <button
                      type="button"
                      class="step-btn"
                      [disabled]="np.semitone_shift >= 6"
                      aria-label="Raise key by 1 semitone"
                      (click)="trigger('key_up')"
                    >
                      <svg lucidePlus [size]="18" aria-hidden="true"></svg>
                    </button>
                  </div>
                </div>
              }

              @if (api.hasPermission('singer_guide_vocal') || api.hasPermission('mic_mute')) {
                <div class="toggle-grid">
                  @if (api.hasPermission('singer_guide_vocal')) {
                    <button
                      type="button"
                      class="toggle-tile"
                      [class.is-active]="quickGuideActive()"
                      [disabled]="!quickGuideAvailable()"
                      [attr.aria-pressed]="quickGuideActive()"
                      (click)="toggleQuickGuide()"
                    >
                      <svg lucideMusic [size]="20" aria-hidden="true"></svg>
                      <span class="tile-label">{{ quickGuideLabel() }}</span>
                      <small>
                        {{ quickGuideActive() ? 'On · ' + unifiedGuidePercent() + '%' : 'Off' }}
                      </small>
                    </button>
                  }

                  @if (api.hasPermission('mic_mute')) {
                    <button
                      type="button"
                      class="toggle-tile"
                      [class.is-danger]="np.mic_active && np.mic_muted"
                      [class.is-active]="np.mic_active && !np.mic_muted"
                      [disabled]="!np.mic_active"
                      [attr.aria-pressed]="np.mic_muted"
                      (click)="trigger('mic_mute_toggle')"
                    >
                      @if (np.mic_muted || !np.mic_active) {
                        <svg lucideMicOff [size]="20" aria-hidden="true"></svg>
                      } @else {
                        <svg lucideMic [size]="20" aria-hidden="true"></svg>
                      }
                      <span class="tile-label">Microphone</span>
                      <small>
                        {{ !np.mic_active ? 'Mic off on host' : np.mic_muted ? 'Muted' : 'Live' }}
                      </small>
                    </button>
                  }
                </div>

                @if (isHybridAudioWithMelody() && api.hasPermission('singer_guide_vocal')) {
                  <div class="guide-source-bar">
                    <span class="guide-source-label">Guide uses</span>
                    <div class="guide-source-switch" role="group" aria-label="Guide audio source">
                      <button
                        type="button"
                        class="guide-src-btn"
                        [class.is-active]="quickGuideTarget() === 'vocals'"
                        [attr.aria-pressed]="quickGuideTarget() === 'vocals'"
                        (click)="setGuidePreference('vocals')"
                      >
                        Vocals
                      </button>
                      <button
                        type="button"
                        class="guide-src-btn"
                        [class.is-active]="quickGuideTarget() === 'melody'"
                        [attr.aria-pressed]="quickGuideTarget() === 'melody'"
                        (click)="setGuidePreference('melody')"
                      >
                        Melody
                      </button>
                    </div>
                  </div>
                }

                @if (
                  np.playback_mode !== 'midi' &&
                  np.has_backing_vocals &&
                  api.hasPermission('singer_guide_vocal')
                ) {
                  <div class="guide-source-bar">
                    <span class="guide-source-label">Backing vocals</span>
                    <button
                      type="button"
                      class="guide-src-btn"
                      [class.is-active]="np.backing_volume > 0.02"
                      [attr.aria-pressed]="np.backing_volume > 0.02"
                      (click)="toggleGuideBackingMute(np.backing_volume)"
                    >
                      {{
                        np.backing_volume > 0.02
                          ? 'On · ' + Math.round(np.backing_volume * 100) + '%'
                          : 'Muted'
                      }}
                    </button>
                  </div>
                }
              }
            </div>
          }

          <!-- Collapsible 1: Singer-Specific Controls -->
          @if (hasSingerDrawer()) {
            <div class="drawer-card">
              <button
                type="button"
                class="drawer-trigger"
                [attr.aria-expanded]="singerDrawerOpen()"
                (click)="toggleDrawer('singer')"
              >
                <span class="drawer-title">
                  <svg lucideSparkles [size]="16" aria-hidden="true"></svg>
                  <span>Singer controls · {{ singerScopeLabel() }}</span>
                </span>
                <svg
                  lucideChevronDown
                  [size]="17"
                  class="chevron"
                  [class.is-open]="singerDrawerOpen()"
                  aria-hidden="true"
                ></svg>
              </button>

              <div class="drawer-collapse" [class.is-open]="singerDrawerOpen()">
                <div class="drawer-inner">
                  <div class="drawer-body">
                    @if (api.hasPermission('singer_guide_vocal')) {
                      @if (np.guide_vocal_available || hasMelodyGuide()) {
                        <div class="slider-row">
                          <div class="slider-head">
                            <span>
                              Guide volume level
                              @if (isHybridAudioWithMelody()) {
                                <small class="inline-sub">
                                  ({{
                                    quickGuideTarget() === 'melody'
                                      ? 'Melody'
                                      : np.has_backing_vocals
                                        ? 'Lead'
                                        : 'Vocals'
                                  }})
                                </small>
                              } @else if (np.playback_mode !== 'midi' && np.has_backing_vocals) {
                                <small class="inline-sub">(Lead)</small>
                              }
                            </span>
                            <span class="tabular">{{ unifiedGuidePercent() }}%</span>
                          </div>
                          <input
                            type="range"
                            class="ctrl-slider"
                            min="0"
                            max="100"
                            step="5"
                            [value]="unifiedGuidePercent()"
                            (change)="onUnifiedGuideVolume($any($event.target).value)"
                          />
                        </div>

                        @if (np.playback_mode !== 'midi' && np.has_backing_vocals) {
                          <div class="slider-row">
                            <div class="slider-head">
                              <span class="head-with-mute">
                                <button
                                  type="button"
                                  class="mute-dot-btn"
                                  [class.is-muted]="np.backing_volume <= 0.02"
                                  aria-label="Toggle backing vocals mute"
                                  (click)="toggleGuideBackingMute(np.backing_volume)"
                                >
                                  @if (np.backing_volume <= 0.02) {
                                    <svg lucideVolumeX [size]="13" aria-hidden="true"></svg>
                                  } @else {
                                    <svg lucideVolume2 [size]="13" aria-hidden="true"></svg>
                                  }
                                </button>
                                <span>Backing vocals</span>
                              </span>
                              <span class="tabular">{{ Math.round(np.backing_volume * 100) }}%</span>
                            </div>
                            <input
                              type="range"
                              class="ctrl-slider"
                              min="0"
                              max="100"
                              step="5"
                              [value]="Math.round(np.backing_volume * 100)"
                              (change)="
                                trigger('guide_backing_volume', {
                                  volume: +$any($event.target).value / 100,
                                })
                              "
                            />
                          </div>
                        }
                      }

                      @if (hasMelodyGuide()) {
                        <label class="switch-row">
                          <span>Auto-duck melody when singing</span>
                          <input
                            type="checkbox"
                            class="r-switch"
                            [checked]="np.guide_auto_duck"
                            (change)="trigger('guide_auto_duck_toggle')"
                          />
                        </label>
                      }
                    }

                    @if (api.hasPermission('singer_tempo') && np.can_adjust_tempo) {
                      <div class="slider-row">
                        <div class="slider-head">
                          <span>Tempo</span>
                          <button
                            type="button"
                            class="mini-reset tabular"
                            [disabled]="Math.abs(np.tempo - 1) < 0.01"
                            (click)="trigger('tempo_reset')"
                          >
                            {{ Math.round(np.tempo * 100) }}%
                          </button>
                        </div>
                        <input
                          type="range"
                          class="ctrl-slider"
                          [min]="Math.round(np.min_tempo * 100)"
                          [max]="Math.round(np.max_tempo * 100)"
                          step="5"
                          [value]="Math.round(np.tempo * 100)"
                          (change)="trigger('tempo_set', { tempo: +$any($event.target).value / 100 })"
                        />
                      </div>
                    }

                    @if (api.hasPermission('singer_timbre') && np.playback_mode !== 'midi') {
                      <div class="chip-block">
                        <span class="sub-label">Vocal timbre</span>
                        <div class="chip-grid-4">
                          @for (m of timbreModes; track m.id) {
                            <button
                              type="button"
                              class="mini-pill"
                              [class.is-active]="np.vocal_timbre_mode === m.id"
                              (click)="trigger('vocal_timbre_mode', { mode: m.id })"
                            >
                              {{ m.label }}
                            </button>
                          }
                        </div>
                      </div>

                      <div class="slider-row">
                        <div class="slider-head">
                          <span>Formant tone</span>
                          <span class="tabular">
                            {{ np.vocal_formant_semitones > 0 ? '+' : '' }}{{ np.vocal_formant_semitones.toFixed(1) }} st
                          </span>
                        </div>
                        <input
                          type="range"
                          class="ctrl-slider"
                          min="-6"
                          max="6"
                          step="0.5"
                          [value]="np.vocal_formant_semitones"
                          (change)="trigger('vocal_formant_set', { semitones: +$any($event.target).value })"
                        />
                      </div>
                    }

                    @if (api.hasPermission('singer_edit_range') && api.currentSinger()) {
                      <button type="button" class="drawer-action-btn" (click)="openRangeFromControls()">
                        <svg lucideSlidersHorizontal [size]="15" aria-hidden="true"></svg>
                        <span>Edit my vocal &amp; comfort range</span>
                      </button>
                    }

                    @if (api.hasPermission('singer_edit_profile') && api.currentSinger()) {
                      <button type="button" class="drawer-action-btn" (click)="api.openProfileEditor()">
                        <svg lucideUser [size]="15" aria-hidden="true"></svg>
                        <span>Edit my profile</span>
                      </button>
                    }
                  </div>
                </div>
              </div>
            </div>
          }

          <!-- Collapsible 2: Stage Mix & Mic Monitoring -->
          @if (hasMixDrawer()) {
            <div class="drawer-card">
              <button
                type="button"
                class="drawer-trigger"
                [attr.aria-expanded]="mixDrawerOpen()"
                (click)="toggleDrawer('mix')"
              >
                <span class="drawer-title">
                  <svg lucideHeadphones [size]="16" aria-hidden="true"></svg>
                  <span>Stage mix &amp; mic</span>
                </span>
                <svg
                  lucideChevronDown
                  [size]="17"
                  class="chevron"
                  [class.is-open]="mixDrawerOpen()"
                  aria-hidden="true"
                ></svg>
              </button>

              <div class="drawer-collapse" [class.is-open]="mixDrawerOpen()">
                <div class="drawer-inner">
                  <div class="drawer-body">
                    @if (api.hasPermission('mic_monitor')) {
                      <div class="mix-subcard" [class.is-inactive]="!np.mic_active">
                        <div class="subcard-head">
                          <span class="sub-label">Microphone &amp; Voice FX</span>
                          <span
                            class="mic-state-chip"
                            [class.is-live]="np.mic_active && !np.mic_muted"
                            [class.is-muted]="np.mic_active && np.mic_muted"
                          >
                            {{ !np.mic_active ? 'Off on host' : np.mic_muted ? 'Muted' : 'Live' }}
                          </span>
                        </div>

                        @if (!np.mic_active) {
                          <p class="mic-off-hint">
                            Turn the microphone on from the host to adjust live monitoring and Voice FX.
                          </p>
                        } @else {
                          <label class="switch-row">
                            <span>Live mic monitor</span>
                            <input
                              type="checkbox"
                              class="r-switch"
                              [checked]="np.mic_monitor_enabled"
                              (change)="trigger('mic_monitor_toggle')"
                            />
                          </label>

                          <div class="slider-row">
                            <div class="slider-head">
                              <span>Monitor level</span>
                              <span class="tabular">{{ Math.round(np.mic_monitor_volume * 100) }}%</span>
                            </div>
                            <input
                              type="range"
                              class="ctrl-slider"
                              min="0"
                              max="200"
                              step="5"
                              [value]="Math.round(np.mic_monitor_volume * 100)"
                              (change)="trigger('mic_monitor_volume', { volume: +$any($event.target).value / 100 })"
                            />
                          </div>

                          <label class="switch-row">
                            <span>Voice FX chain</span>
                            <input
                              type="checkbox"
                              class="r-switch"
                              [checked]="np.voice_fx_enabled"
                              (change)="trigger('voice_fx_toggle')"
                            />
                          </label>

                          <label class="switch-row">
                            <span class="fx-follow-label">
                              <span>Auto-follow song FX</span>
                              <small>
                                {{
                                  np.voice_fx_has_song_profile
                                    ? 'Matched to analyzed song vocal style'
                                    : 'Using preset baseline'
                                }}
                              </small>
                            </span>
                            <input
                              type="checkbox"
                              class="r-switch"
                              [checked]="np.voice_fx_auto_follow"
                              (change)="trigger('voice_fx_auto_follow_toggle')"
                            />
                          </label>

                          <div class="chip-block">
                            <span class="sub-label">Voice FX preset</span>
                            <div class="chip-grid-wrap">
                              @for (p of voiceFxPresets; track p.id) {
                                <button
                                  type="button"
                                  class="mini-pill"
                                  [class.is-active]="np.voice_fx_preset === p.id"
                                  (click)="trigger('voice_fx_preset_set', { preset: p.id })"
                                >
                                  {{ p.label }}
                                </button>
                              }
                            </div>
                          </div>
                        }
                      </div>
                    }

                    @if (api.hasPermission('audio_mix')) {
                      @if (np.playback_mode !== 'midi' || hasMelodyGuide()) {
                        <div class="mix-subcard">
                          <span class="sub-label">Vocals &amp; Guide Mix</span>

                          @if (np.playback_mode !== 'midi') {
                            <div class="slider-row">
                              <div class="slider-head">
                                <span class="head-with-mute">
                                  <button
                                    type="button"
                                    class="mute-dot-btn"
                                    [class.is-muted]="np.vocals_volume <= 0.02"
                                    aria-label="Toggle lead vocals mute"
                                    (click)="toggleChannelMute('vocals', np.vocals_volume)"
                                  >
                                    @if (np.vocals_volume <= 0.02) {
                                      <svg lucideVolumeX [size]="13" aria-hidden="true"></svg>
                                    } @else {
                                      <svg lucideVolume2 [size]="13" aria-hidden="true"></svg>
                                    }
                                  </button>
                                  <span>Lead vocals</span>
                                </span>
                                <span class="tabular">{{ Math.round(np.vocals_volume * 100) }}%</span>
                              </div>
                              <input
                                type="range"
                                class="ctrl-slider"
                                min="0"
                                max="100"
                                step="5"
                                [value]="Math.round(np.vocals_volume * 100)"
                                (change)="trigger('mix_vocals_volume', { volume: +$any($event.target).value / 100 })"
                              />
                            </div>

                            @if (np.has_backing_vocals) {
                              <div class="slider-row">
                                <div class="slider-head">
                                  <span class="head-with-mute">
                                    <button
                                      type="button"
                                      class="mute-dot-btn"
                                      [class.is-muted]="np.backing_volume <= 0.02"
                                      aria-label="Toggle backing vocals mute"
                                      (click)="toggleChannelMute('backing', np.backing_volume)"
                                    >
                                      @if (np.backing_volume <= 0.02) {
                                        <svg lucideVolumeX [size]="13" aria-hidden="true"></svg>
                                      } @else {
                                        <svg lucideVolume2 [size]="13" aria-hidden="true"></svg>
                                      }
                                    </button>
                                    <span>Backing vocals</span>
                                  </span>
                                  <span class="tabular">{{ Math.round(np.backing_volume * 100) }}%</span>
                                </div>
                                <input
                                  type="range"
                                  class="ctrl-slider"
                                  min="0"
                                  max="100"
                                  step="5"
                                  [value]="Math.round(np.backing_volume * 100)"
                                  (change)="trigger('mix_backing_volume', { volume: +$any($event.target).value / 100 })"
                                />
                              </div>
                            }
                          }

                          @if (hasMelodyGuide()) {
                            <div class="slider-row">
                              <div class="slider-head">
                                <span class="head-with-mute">
                                  <button
                                    type="button"
                                    class="mute-dot-btn"
                                    [class.is-muted]="!(np.melody_guide_active ?? np.guide_vocal_active) || ((np.playback_mode === 'midi' ? np.guide_vocal_volume : (np.melody_guide_volume ?? 0.35)) <= 0.02)"
                                    aria-label="Toggle melody guide"
                                    (click)="trigger(np.playback_mode === 'midi' ? 'guide_vocal_toggle' : 'melody_guide_toggle')"
                                  >
                                    @if (!(np.melody_guide_active ?? np.guide_vocal_active)) {
                                      <svg lucideVolumeX [size]="13" aria-hidden="true"></svg>
                                    } @else {
                                      <svg lucideMusic [size]="13" aria-hidden="true"></svg>
                                    }
                                  </button>
                                  <span>Melody guide</span>
                                </span>
                                <span class="tabular">
                                  {{
                                    (np.melody_guide_active ?? np.guide_vocal_active)
                                      ? Math.round(
                                          (np.playback_mode === 'midi'
                                            ? np.guide_vocal_volume
                                            : (np.melody_guide_volume ?? 0.35)) * 100
                                        ) + '%'
                                      : 'Off'
                                  }}
                                </span>
                              </div>
                              <input
                                type="range"
                                class="ctrl-slider"
                                min="0"
                                max="100"
                                step="5"
                                [value]="
                                  (np.melody_guide_active ?? np.guide_vocal_active)
                                    ? Math.round(
                                        (np.playback_mode === 'midi'
                                          ? np.guide_vocal_volume
                                          : (np.melody_guide_volume ?? 0.35)) * 100
                                      )
                                    : 0
                                "
                                (change)="
                                  trigger(
                                    np.playback_mode === 'midi'
                                      ? 'guide_vocal_volume'
                                      : 'melody_guide_volume',
                                    { volume: +$any($event.target).value / 100 }
                                  )
                                "
                              />
                            </div>
                          }
                        </div>
                      }

                      <div class="mix-subcard">
                        <span class="sub-label">Track &amp; Instruments</span>

                        <div class="slider-row">
                          <div class="slider-head">
                            <span>{{ np.playback_mode === 'midi' ? 'Backing track' : 'Instrumental' }}</span>
                            <span class="tabular">{{ Math.round(np.instrumental_volume * 100) }}%</span>
                          </div>
                          <input
                            type="range"
                            class="ctrl-slider"
                            min="0"
                            max="100"
                            step="5"
                            [value]="Math.round(np.instrumental_volume * 100)"
                            (change)="trigger('mix_instrumental_volume', { volume: +$any($event.target).value / 100 })"
                          />
                        </div>

                        @if (np.playback_mode !== 'midi' && (np.instrument_stems?.length ?? 0) > 0) {
                          <div class="inst-stems-box">
                            <span class="sub-label">Separate instruments</span>
                            @for (stem of np.instrument_stems; track stem.id) {
                              <div class="slider-row">
                                <div class="slider-head">
                                  <span>{{ stem.label }}</span>
                                  <span class="tabular">{{ Math.round(stem.volume * 100) }}%</span>
                                </div>
                                <input
                                  type="range"
                                  class="ctrl-slider"
                                  min="0"
                                  max="100"
                                  step="5"
                                  [value]="Math.round(stem.volume * 100)"
                                  (change)="trigger('mix_instrument_stem_volume', { stem_id: stem.id, volume: +$any($event.target).value / 100 })"
                                />
                              </div>
                            }
                          </div>
                        }

                        <div class="slider-row">
                          <div class="slider-head">
                            <span>Output boost</span>
                            <span class="tabular">+{{ Math.max(0, np.volume_boost_db).toFixed(1) }} dB</span>
                          </div>
                          <input
                            type="range"
                            class="ctrl-slider"
                            min="0"
                            max="6"
                            step="0.5"
                            [value]="Math.max(0, Math.min(6, np.volume_boost_db))"
                            (change)="trigger('mix_boost_db', { db: +$any($event.target).value })"
                          />
                        </div>

                        @if (np.playback_mode !== 'midi') {
                          <div class="chip-block">
                            <span class="sub-label">Vocal Pocket</span>
                            <div class="chip-grid-4">
                              @for (p of pocketPresets; track p.label) {
                                <button
                                  type="button"
                                  class="mini-pill"
                                  [class.is-active]="Math.abs(np.vocal_pocket_depth - p.depth) < 0.08"
                                  (click)="trigger('mix_vocal_pocket', { depth: p.depth })"
                                >
                                  {{ p.label }}
                                </button>
                              }
                            </div>
                          </div>
                        }
                      </div>
                    }
                  </div>
                </div>
              </div>
            </div>
          }

          <!-- Collapsible 3: Lyrics & Party Management -->
          @if (hasPartyDrawer()) {
            <div class="drawer-card">
              <button
                type="button"
                class="drawer-trigger"
                [attr.aria-expanded]="partyDrawerOpen()"
                (click)="toggleDrawer('party')"
              >
                <span class="drawer-title">
                  <svg lucideUsers [size]="16" aria-hidden="true"></svg>
                  <span>Lyrics &amp; party</span>
                </span>
                <svg
                  lucideChevronDown
                  [size]="17"
                  class="chevron"
                  [class.is-open]="partyDrawerOpen()"
                  aria-hidden="true"
                ></svg>
              </button>

              <div class="drawer-collapse" [class.is-open]="partyDrawerOpen()">
                <div class="drawer-inner">
                  <div class="drawer-body">
                    @if (api.hasPermission('lyrics_controls')) {
                      <label class="switch-row">
                        <span class="icon-label">
                          <svg lucideLanguages [size]="15" aria-hidden="true"></svg>
                          <span>Romanized lyrics</span>
                        </span>
                        <input
                          type="checkbox"
                          class="r-switch"
                          [checked]="np.lyrics_display_mode === 'transliteration'"
                          (change)="trigger('lyrics_script_toggle')"
                        />
                      </label>

                      <div class="inline-stepper-row">
                        <span>Lyrics size</span>
                        <div class="key-stepper">
                          <button
                            type="button"
                            class="step-btn is-sm"
                            aria-label="Decrease lyrics size"
                            (click)="trigger('lyrics_size_step', { delta: -0.1 })"
                          >
                            <svg lucideMinus [size]="16" aria-hidden="true"></svg>
                          </button>
                          <span class="size-val tabular">{{ Math.round(np.lyrics_scale * 100) }}%</span>
                          <button
                            type="button"
                            class="step-btn is-sm"
                            aria-label="Increase lyrics size"
                            (click)="trigger('lyrics_size_step', { delta: 0.1 })"
                          >
                            <svg lucidePlus [size]="16" aria-hidden="true"></svg>
                          </button>
                        </div>
                      </div>

                      <div class="chip-block">
                        <span class="sub-label">Lyrics color</span>
                        <div class="chip-grid-4">
                          @for (cm of lyricsColorModes; track cm.id) {
                            <button
                              type="button"
                              class="mini-pill"
                              [class.is-active]="(np.lyrics_color_mode ?? 'automatic') === cm.id"
                              (click)="trigger('lyrics_color_mode_set', { mode: cm.id })"
                            >
                              {{ cm.label }}
                            </button>
                          }
                        </div>
                      </div>

                      <div class="chip-block">
                        <span class="sub-label">Pitch guide</span>
                        <div class="chip-grid-4">
                          @for (pm of pitchGuideModes; track pm.id) {
                            <button
                              type="button"
                              class="mini-pill"
                              [class.is-active]="(np.pitch_guide_mode ?? 'ribbon') === pm.id"
                              (click)="trigger('pitch_guide_mode_set', { mode: pm.id })"
                            >
                              {{ pm.label }}
                            </button>
                          }
                        </div>
                      </div>

                      <label class="switch-row">
                        <span>Live scoring</span>
                        <input
                          type="checkbox"
                          class="r-switch"
                          [checked]="np.scoring_enabled === true"
                          (change)="trigger('scoring_toggle')"
                        />
                      </label>
                    }

                    @if (api.hasPermission('party_manage')) {
                      <label class="switch-row">
                        <span>Round-robin turns</span>
                        <input
                          type="checkbox"
                          class="r-switch"
                          [checked]="api.roundRobinEnabled()"
                          (change)="trigger('party_round_robin_toggle')"
                        />
                      </label>
                    }

                    @if (api.hasPermission('host_ui_scale')) {
                      <div class="inline-stepper-row">
                        <div class="key-label">
                          <span>Host UI scale</span>
                          <small>Desktop screen size (80%–200%)</small>
                        </div>
                        <div class="key-stepper">
                          <button
                            type="button"
                            class="step-btn is-sm"
                            [disabled]="!canDecreaseHostScale()"
                            aria-label="Decrease host UI scale"
                            (click)="stepHostUiScale(-0.05)"
                          >
                            <svg lucideMinus [size]="16" aria-hidden="true"></svg>
                          </button>
                          <button
                            type="button"
                            class="key-readout is-sm tabular"
                            [class.is-shifted]="!hostScaleIsDefault()"
                            [disabled]="hostScaleIsDefault()"
                            aria-label="Reset host UI scale to 100%"
                            (click)="resetHostUiScale()"
                          >
                            {{ hostScalePercent() }}%
                          </button>
                          <button
                            type="button"
                            class="step-btn is-sm"
                            [disabled]="!canIncreaseHostScale()"
                            aria-label="Increase host UI scale"
                            (click)="stepHostUiScale(0.05)"
                          >
                            <svg lucidePlus [size]="16" aria-hidden="true"></svg>
                          </button>
                        </div>
                      </div>
                    }
                  </div>
                </div>
              </div>
            </div>
          }
        }
      }
    </section>
  `,
  styles: `
    .controls-view {
      display: flex;
      flex-direction: column;
      gap: 0.8rem;
      padding-top: 0.9rem;
    }

    .hero-eyebrow-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }

    .hero-eyebrow-right {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      flex-shrink: 0;
    }

    .cfg-mode-tag {
      padding: 0.16rem 0.48rem;
      border-radius: 99rem;
      background: rgba(111, 211, 227, 0.16);
      color: #c2f4fc;
      font-size: 0.66rem;
      font-weight: 700;
      letter-spacing: 0.03em;
    }

    .source-switch {
      display: inline-grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      padding: 0.16rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.09);
      gap: 0.15rem;
      flex-shrink: 0;
    }

    .src-btn {
      min-height: 1.85rem;
      padding: 0 0.6rem;
      border: 0;
      border-radius: 99rem;
      background: transparent;
      color: rgba(255, 255, 255, 0.68);
      font: inherit;
      font-size: 0.72rem;
      font-weight: 660;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }

      &:disabled {
        opacity: 0.55;
      }
    }

    .midi-mode-tag {
      padding: 0.16rem 0.52rem;
      border-radius: 99rem;
      background: rgba(245, 194, 107, 0.18);
      color: #fde68a;
      font-size: 0.68rem;
      font-weight: 720;
    }

    .key-title-line {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      flex-wrap: wrap;
    }

    .auto-key-pill {
      min-height: 1.55rem;
      padding: 0 0.5rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.09);
      color: rgba(255, 255, 255, 0.65);
      font: inherit;
      font-size: 0.66rem;
      font-weight: 680;
      cursor: pointer;

      &.is-active {
        background: rgba(113, 207, 169, 0.22);
        box-shadow: inset 0 1px 0 rgba(155, 240, 204, 0.34);
        color: #c2fae3;
      }
    }

    .chip-grid-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.42rem;
    }

    .guide-source-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      padding: 0.45rem 0.65rem;
      border-radius: 0.9rem;
      background: rgba(255, 255, 255, 0.045);
    }

    .guide-source-label {
      font-size: 0.74rem;
      font-weight: 660;
      color: rgba(255, 255, 255, 0.68);
    }

    .guide-source-switch {
      display: inline-grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.18rem;
      padding: 0.18rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.08);
    }

    .guide-src-btn {
      min-height: 2rem;
      padding: 0 0.78rem;
      border: 0;
      border-radius: 99rem;
      background: transparent;
      color: rgba(255, 255, 255, 0.68);
      font: inherit;
      font-size: 0.76rem;
      font-weight: 640;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .fx-follow-label {
      display: grid;
      gap: 0.06rem;

      small {
        font-size: 0.7rem;
        font-weight: 520;
        color: rgba(255, 255, 255, 0.52);
      }
    }

    .chip-grid-wrap {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;

      .mini-pill {
        flex: 1 0 auto;
        padding: 0 0.72rem;
      }
    }

    .inst-stems-box,
    .mix-subcard {
      display: grid;
      gap: 0.65rem;
      padding: 0.72rem 0.78rem;
      border-radius: 0.95rem;
      background: rgba(255, 255, 255, 0.045);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);

      &.is-inactive {
        opacity: 0.68;
      }
    }

    .subcard-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }

    .mic-state-chip {
      padding: 0.14rem 0.52rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.64);
      font-size: 0.68rem;
      font-weight: 700;

      &.is-live {
        background: rgba(113, 207, 169, 0.2);
        color: #b7f7dc;
      }

      &.is-muted {
        background: rgba(242, 114, 114, 0.2);
        color: #ffc5c5;
      }
    }

    .mic-off-hint {
      margin: 0;
      font-size: 0.78rem;
      line-height: 1.4;
      color: rgba(255, 255, 255, 0.56);
    }

    .inline-sub {
      margin-left: 0.25rem;
      font-size: 0.74rem;
      font-weight: 560;
      color: rgba(255, 255, 255, 0.56);
    }

    .head-with-mute {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
    }

    .mute-dot-btn {
      display: grid;
      place-items: center;
      width: 1.75rem;
      height: 1.75rem;
      border: 0;
      border-radius: 50%;
      background: rgba(111, 211, 227, 0.18);
      color: #b8f4fd;
      cursor: pointer;

      &.is-muted {
        background: rgba(255, 255, 255, 0.08);
        color: rgba(255, 255, 255, 0.45);
      }
    }

    .key-readout.is-sm {
      min-width: 3.35rem;
      min-height: 2.75rem;
      font-size: 0.82rem;
    }

    .now-card,
    .deck-card,
    .locked-card,
    .drawer-card {
      border-radius: 1.25rem;
      background: var(--remote-card);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
    }

    .now-card,
    .deck-card,
    .locked-card {
      padding: 1.05rem;
    }

    .now-card {
      display: flex;
      flex-direction: column;
      gap: 0.95rem;
    }

    .hero-row {
      display: flex;
      align-items: center;
      gap: 0.9rem;
    }

    .hero-art {
      width: 5.25rem;
      height: 5.25rem;
      aspect-ratio: 1;
      flex-shrink: 0;
      border-radius: 0.9rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.08);
      display: grid;
      place-items: center;
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.34);

      img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
    }

    .hero-art-fallback {
      color: rgba(255, 255, 255, 0.34);
      display: grid;
      place-items: center;
    }

    .hero-copy {
      flex: 1 1 auto;
      min-width: 0;
      display: grid;
      gap: 0.16rem;
    }

    .status-eyebrow {
      font-size: 0.72rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #6fd3e3;
    }

    .hero-title {
      margin: 0;
      font-size: 1.05rem;
      font-weight: 700;
      line-height: 1.25;
      color: #fff;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .hero-artist {
      margin: 0;
      font-size: 0.85rem;
      color: rgba(255, 255, 255, 0.62);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .singer-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-top: 0.22rem;
    }

    .singer-chip {
      padding: 0.15rem 0.55rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.11);
      font-size: 0.72rem;
      font-weight: 640;
      color: rgba(255, 255, 255, 0.92);
    }

    .progress-block {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      align-items: center;
      gap: 0.55rem;
    }

    .progress-track {
      height: 0.34rem;
      border-radius: 99rem;
      background: rgba(255, 255, 255, 0.12);
      overflow: hidden;
    }

    .progress-fill {
      height: 100%;
      width: 100%;
      transform-origin: left center;
      border-radius: inherit;
      background: linear-gradient(90deg, #6fd3e3, #b6a8e6);
      transition: transform 250ms linear;
    }

    .scrub-slider,
    .ctrl-slider {
      width: 100%;
      accent-color: #6fd3e3;
      height: 1.8rem;
      margin: 0;
      cursor: pointer;
    }

    .time-edge {
      min-width: 2.35rem;
      font-size: 0.74rem;
      font-weight: 620;
      color: rgba(255, 255, 255, 0.58);

      &.is-end {
        text-align: right;
      }
    }

    .locked-card {
      display: flex;
      align-items: flex-start;
      gap: 0.8rem;
    }

    .locked-icon {
      display: grid;
      place-items: center;
      width: 2.5rem;
      height: 2.5rem;
      flex-shrink: 0;
      border-radius: 0.8rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.7);
    }

    .locked-copy {
      display: grid;
      gap: 0.35rem;

      strong {
        font-size: 0.92rem;
        font-weight: 650;
      }

      p {
        margin: 0;
        font-size: 0.82rem;
        line-height: 1.45;
        color: rgba(255, 255, 255, 0.6);
      }
    }

    .inline-range-btn {
      justify-self: start;
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      min-height: 2.65rem;
      margin-top: 0.2rem;
      padding: 0 0.85rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(111, 211, 227, 0.16);
      color: #bff4fc;
      font: inherit;
      font-size: 0.82rem;
      font-weight: 620;
      cursor: pointer;
    }

    .deck-card {
      display: flex;
      flex-direction: column;
      gap: 0.85rem;
    }

    .transport-row {
      display: grid;
      grid-template-columns: 1.35fr 1fr;
      gap: 0.6rem;

      &.has-prev {
        grid-template-columns: 3.5rem 1.35fr 1fr;
      }
    }

    .transport-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      min-height: 3.45rem;
      border: 0;
      border-radius: 1rem;
      background: var(--liquid-glass-surface);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
      color: #fff;
      font: inherit;
      font-size: 0.94rem;
      font-weight: 680;
      cursor: pointer;
      transition: transform 140ms var(--ease-out), opacity 150ms ease;

      &.is-primary {
        background: var(--liquid-glass-cta);
        box-shadow: var(--liquid-glass-cta-sheen);
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.26);
      }

      &:active:not(:disabled) {
        transform: scale(0.96);
      }

      &:disabled {
        opacity: 0.42;
      }
    }

    .key-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.7rem 0.75rem;
      border-radius: 1rem;
      background: rgba(255, 255, 255, 0.05);
    }

    .key-label {
      display: grid;
      gap: 0.08rem;
      min-width: 0;

      span {
        font-size: 0.88rem;
        font-weight: 640;
      }

      small {
        font-size: 0.72rem;
        color: rgba(255, 255, 255, 0.52);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    }

    .key-stepper {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      flex-shrink: 0;
    }

    .step-btn {
      display: grid;
      place-items: center;
      width: 3rem;
      height: 3rem;
      border: 0;
      border-radius: 0.85rem;
      background: rgba(255, 255, 255, 0.11);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2);
      color: #fff;
      cursor: pointer;

      &.is-sm {
        width: 2.75rem;
        height: 2.75rem;
      }

      &:active:not(:disabled) {
        transform: scale(0.94);
      }

      &:disabled {
        opacity: 0.38;
      }
    }

    .key-readout {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.3rem;
      min-width: 4.1rem;
      min-height: 3rem;
      padding: 0 0.6rem;
      border: 0;
      border-radius: 0.85rem;
      background: rgba(255, 255, 255, 0.06);
      color: rgba(255, 255, 255, 0.86);
      font: inherit;
      font-size: 0.88rem;
      font-weight: 700;
      cursor: pointer;

      &.is-shifted {
        background: rgba(111, 211, 227, 0.18);
        color: #b4f3fc;
      }
    }

    .toggle-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.6rem;
    }

    .toggle-tile {
      display: grid;
      justify-items: start;
      gap: 0.2rem;
      min-height: 4.6rem;
      padding: 0.78rem 0.9rem;
      border: 0;
      border-radius: 1rem;
      background: rgba(255, 255, 255, 0.075);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
      color: rgba(255, 255, 255, 0.88);
      font: inherit;
      text-align: left;
      cursor: pointer;

      &:active:not(:disabled) {
        transform: scale(0.96);
      }

      &:disabled {
        opacity: 0.42;
      }

      &.is-active {
        background: rgba(113, 207, 169, 0.2);
        box-shadow:
          inset 0 1px 0 rgba(155, 240, 204, 0.34),
          inset 0 0 0 1px rgba(113, 207, 169, 0.28);
        color: #c8fae5;
      }

      &.is-danger {
        background: rgba(242, 114, 114, 0.2);
        box-shadow:
          inset 0 1px 0 rgba(255, 180, 180, 0.32),
          inset 0 0 0 1px rgba(242, 114, 114, 0.32);
        color: #ffc5c5;
      }

      .tile-label {
        font-size: 0.86rem;
        font-weight: 660;
        margin-top: 0.12rem;
      }

      small {
        font-size: 0.74rem;
        opacity: 0.74;
      }
    }

    /* Smooth collapsible granular control drawers */
    .drawer-card {
      overflow: hidden;
    }

    .drawer-trigger {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.65rem;
      width: 100%;
      min-height: 3.3rem;
      padding: 0 1.05rem;
      border: 0;
      background: transparent;
      color: rgba(255, 255, 255, 0.92);
      font: inherit;
      font-size: 0.88rem;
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

    .drawer-title {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .drawer-collapse {
      display: grid;
      grid-template-rows: 0fr;
      opacity: 0;
      transition: grid-template-rows 220ms var(--ease-spring-soft), opacity 170ms ease;

      &.is-open {
        grid-template-rows: 1fr;
        opacity: 1;
      }
    }

    .drawer-inner {
      overflow: hidden;
    }

    .drawer-body {
      display: grid;
      gap: 0.85rem;
      padding: 0.15rem 1.05rem 1.05rem;
    }

    .slider-row {
      display: grid;
      gap: 0.25rem;
    }

    .slider-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 0.82rem;
      font-weight: 600;
      color: rgba(255, 255, 255, 0.82);
    }

    .mini-reset {
      padding: 0.16rem 0.52rem;
      border: 0;
      border-radius: 99rem;
      background: rgba(111, 211, 227, 0.16);
      color: #b4f3fc;
      font: inherit;
      font-size: 0.78rem;
      font-weight: 700;
      cursor: pointer;

      &:disabled {
        background: transparent;
        color: rgba(255, 255, 255, 0.65);
      }
    }

    .switch-row,
    .inline-stepper-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      min-height: 2.75rem;
      font-size: 0.84rem;
      font-weight: 600;
      color: rgba(255, 255, 255, 0.88);
    }

    .icon-label {
      display: inline-flex;
      align-items: center;
      gap: 0.42rem;
    }

    .size-val {
      min-width: 3rem;
      text-align: center;
      font-weight: 700;
    }

    .r-switch {
      appearance: none;
      width: 2.95rem;
      height: 1.72rem;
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
        width: 1.36rem;
        height: 1.36rem;
        border-radius: 50%;
        background: #fff;
        transition: transform 200ms var(--ease-spring-soft);
      }

      &:checked {
        background: #71cfa9;

        &::after {
          transform: translate3d(1.22rem, 0, 0);
        }
      }
    }

    .chip-block {
      display: grid;
      gap: 0.42rem;
    }

    .sub-label {
      font-size: 0.74rem;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: rgba(255, 255, 255, 0.54);
    }

    .chip-grid-4 {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 0.4rem;
    }

    .mini-pill {
      min-height: 2.65rem;
      padding: 0 0.35rem;
      border: 0;
      border-radius: 0.78rem;
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.78);
      font: inherit;
      font-size: 0.76rem;
      font-weight: 620;
      cursor: pointer;

      &.is-active {
        background: var(--liquid-glass-active);
        box-shadow: var(--liquid-glass-active-sheen);
        color: #fff;
      }
    }

    .drawer-action-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      min-height: 2.95rem;
      border: 0;
      border-radius: 0.9rem;
      background: rgba(111, 211, 227, 0.14);
      box-shadow: inset 0 1px 0 rgba(111, 211, 227, 0.28);
      color: #bff4fc;
      font: inherit;
      font-size: 0.84rem;
      font-weight: 640;
      cursor: pointer;

      &:active {
        transform: scale(0.97);
      }
    }
  `,
})
export class RemoteControls {
  readonly api = inject(RemoteApiService);
  private readonly haptics = inject(RemoteHapticsService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly Math = Math;
  readonly timbreModes = TIMBRE_MODES;
  readonly pocketPresets = POCKET_PRESETS;
  readonly voiceFxPresets = VOICE_FX_PRESETS;
  readonly lyricsColorModes = LYRICS_COLOR_MODES;
  readonly pitchGuideModes = PITCH_GUIDE_MODES;

  private lastLeadVocalsVol = 0.25;
  private lastBackingVocalsVol = 1;

  readonly tickNow = signal(Date.now());
  readonly singerDrawerOpen = signal(false);
  readonly mixDrawerOpen = signal(false);
  readonly partyDrawerOpen = signal(false);
  readonly guidePreference = signal<'vocals' | 'melody'>(readGuidePref());

  private ticker: ReturnType<typeof setInterval> | null = null;

  readonly idleFirstQueued = computed(() =>
    !this.api.nowPlaying()?.display_title ? (this.api.queue()[0] ?? null) : null,
  );

  readonly heroCoverUrl = computed(() =>
    this.api.coverSrc(this.api.nowPlaying()?.cover_url || this.idleFirstQueued()?.cover_url),
  );

  readonly hasMelodyGuide = computed(() => {
    const np = this.api.nowPlaying();
    if (!np) return false;
    return Boolean(
      np.melody_guide_available ?? (np.playback_mode === 'midi' && np.guide_vocal_available),
    );
  });

  readonly isHybridAudioWithMelody = computed(() => {
    const np = this.api.nowPlaying();
    return Boolean(np && np.playback_mode === 'audio' && this.hasMelodyGuide());
  });

  readonly songConfigBadge = computed(() => {
    const np = this.api.nowPlaying();
    if (!np?.display_title) return null;
    if (np.has_audio && np.has_midi && np.playback_mode !== 'midi') return 'Hybrid';
    if (np.playback_mode === 'midi') return null;
    if ((np.instrument_stems?.length ?? 0) > 0) return 'Multi-Stem';
    if (np.has_backing_vocals) return '3-Stem';
    return null;
  });

  readonly quickGuideTarget = computed<'vocals' | 'melody'>(() => {
    const np = this.api.nowPlaying();
    if (!np) return 'vocals';
    if (np.playback_mode === 'midi') return 'melody';
    if (this.hasMelodyGuide()) {
      const vocOn = np.guide_vocal_active;
      const melOn = Boolean(np.melody_guide_active);
      if (melOn && !vocOn) return 'melody';
      if (vocOn && !melOn) return 'vocals';
      return this.guidePreference();
    }
    return 'vocals';
  });

  readonly quickGuideActive = computed(() => {
    const np = this.api.nowPlaying();
    if (!np) return false;
    return this.quickGuideTarget() === 'melody'
      ? Boolean(np.melody_guide_active ?? np.guide_vocal_active)
      : np.guide_vocal_active;
  });

  readonly unifiedGuidePercent = computed(() => {
    const np = this.api.nowPlaying();
    if (!np || !this.quickGuideActive()) return 0;
    const vol =
      np.playback_mode === 'midi' || this.quickGuideTarget() === 'melody'
        ? (np.melody_guide_volume ?? np.guide_vocal_volume ?? 0.35)
        : np.guide_vocal_volume;
    return Math.round(Math.max(0, Math.min(1, vol)) * 100);
  });

  readonly quickGuideAvailable = computed(() => {
    const np = this.api.nowPlaying();
    if (!np) return false;
    return this.quickGuideTarget() === 'melody' ? this.hasMelodyGuide() : np.guide_vocal_available;
  });

  readonly quickGuideLabel = computed(() => {
    if (this.quickGuideTarget() === 'melody') return 'Guide Melody';
    return this.api.nowPlaying()?.has_backing_vocals ? 'Guide Lead' : 'Guide Vocal';
  });

  readonly singerScopeLabel = computed(() => {
    const names = this.api.nowPlaying()?.singer_names ?? [];
    if (names.length > 0) return names.join(' & ');
    return this.api.currentSinger()?.name ?? 'Active singer';
  });

  readonly hasCoreDeck = computed(
    () =>
      this.api.hasPermission('playback_play_pause') ||
      this.api.hasPermission('playback_skip') ||
      this.api.hasPermission('singer_key') ||
      this.api.hasPermission('singer_guide_vocal') ||
      this.api.hasPermission('mic_mute'),
  );

  readonly hasSingerDrawer = computed(
    () =>
      this.api.hasPermission('singer_guide_vocal') ||
      this.api.hasPermission('singer_tempo') ||
      this.api.hasPermission('singer_timbre') ||
      this.api.hasPermission('singer_key') ||
      this.api.hasPermission('singer_edit_range') ||
      this.api.hasPermission('singer_edit_profile'),
  );

  readonly hasMixDrawer = computed(
    () => this.api.hasPermission('mic_monitor') || this.api.hasPermission('audio_mix'),
  );

  readonly hasPartyDrawer = computed(
    () =>
      this.api.hasPermission('lyrics_controls') ||
      this.api.hasPermission('party_manage') ||
      this.api.hasPermission('host_ui_scale'),
  );

  readonly hostScaleValue = computed(() => {
    const raw = this.api.nowPlaying()?.host_ui_scale ?? 1;
    return Math.round(Math.max(0.8, Math.min(2.0, raw)) * 20) / 20;
  });
  readonly hostScalePercent = computed(() => Math.round(this.hostScaleValue() * 100));
  readonly canDecreaseHostScale = computed(() => this.hostScaleValue() > 0.801);
  readonly canIncreaseHostScale = computed(() => this.hostScaleValue() < 1.999);
  readonly hostScaleIsDefault = computed(() => Math.abs(this.hostScaleValue() - 1) < 0.01);

  readonly hasAnyControl = computed(
    () =>
      this.hasCoreDeck() ||
      this.hasSingerDrawer() ||
      this.hasMixDrawer() ||
      this.hasPartyDrawer(),
  );

  readonly liveSeconds = computed(() => {
    const np = this.api.nowPlaying();
    if (!np) return 0;
    return interpolatePlaybackSeconds(
      np.current_seconds,
      np.duration_seconds,
      np.updated_at_ms,
      np.is_playing,
      this.tickNow(),
    );
  });

  readonly progressRatio = computed(() => {
    const dur = this.api.nowPlaying()?.duration_seconds ?? 0;
    if (dur <= 0) return 0;
    return Math.max(0, Math.min(1, this.liveSeconds() / dur));
  });

  readonly keyLabel = computed(() => {
    const st = this.api.nowPlaying()?.semitone_shift ?? 0;
    if (st === 0) return '0 st';
    return `${st > 0 ? '+' : '−'}${Math.abs(st)} st`;
  });

  constructor() {
    effect(() => {
      const playing = this.api.nowPlaying()?.is_playing === true;
      untracked(() => {
        this.tickNow.set(Date.now());
        if (playing) {
          this.startTicker();
        } else {
          this.stopTicker();
        }
      });
    });

    this.destroyRef.onDestroy(() => this.stopTicker());
  }

  formatDur(seconds: number | null): string {
    return formatDuration(seconds);
  }

  onSeek(val: string): void {
    const sec = Number(val);
    if (!Number.isFinite(sec)) return;
    void this.api.sendCommand('seek', { seconds: sec });
  }

  trigger(action: RemotePlaybackAction, payload?: Record<string, unknown>): void {
    if (
      action === 'play_pause' ||
      action === 'skip' ||
      action === 'previous' ||
      action === 'playback_mode_set'
    ) {
      this.haptics.impact();
    } else if (
      action === 'key_up' ||
      action === 'key_down' ||
      action === 'key_reset' ||
      action === 'lyrics_size_step' ||
      action.endsWith('_volume') ||
      action === 'mix_boost_db' ||
      action === 'tempo_set' ||
      action === 'vocal_formant_set'
    ) {
      this.haptics.tick();
    } else {
      this.haptics.tap();
    }
    void this.api.sendCommand(action, payload);
  }

  toggleDrawer(which: 'singer' | 'mix' | 'party'): void {
    this.haptics.tap();
    if (which === 'singer') this.singerDrawerOpen.update((v) => !v);
    else if (which === 'mix') this.mixDrawerOpen.update((v) => !v);
    else this.partyDrawerOpen.update((v) => !v);
  }

  openRangeFromControls(): void {
    this.haptics.tap();
    this.api.openRangeEditor();
  }

  stepHostUiScale(delta: number): void {
    const next = Math.round(Math.max(0.8, Math.min(2.0, this.hostScaleValue() + delta)) * 20) / 20;
    this.trigger('host_ui_scale_set', { scale: next });
  }

  resetHostUiScale(): void {
    this.trigger('host_ui_scale_set', { scale: 1 });
  }

  toggleGuideBackingMute(currentVol: number): void {
    if (currentVol > 0.02) {
      this.lastBackingVocalsVol = currentVol;
      this.trigger('guide_backing_volume', { volume: 0 });
    } else {
      this.trigger('guide_backing_volume', {
        volume: this.lastBackingVocalsVol > 0.02 ? this.lastBackingVocalsVol : 1,
      });
    }
  }

  toggleChannelMute(channel: 'vocals' | 'backing', currentVol: number): void {
    if (channel === 'vocals') {
      if (currentVol > 0.02) {
        this.lastLeadVocalsVol = currentVol;
        this.trigger('mix_vocals_volume', { volume: 0 });
      } else {
        this.trigger('mix_vocals_volume', { volume: this.lastLeadVocalsVol > 0.02 ? this.lastLeadVocalsVol : 0.25 });
      }
      return;
    }
    if (currentVol > 0.02) {
      this.lastBackingVocalsVol = currentVol;
      this.trigger('mix_backing_volume', { volume: 0 });
    } else {
      this.trigger('mix_backing_volume', { volume: this.lastBackingVocalsVol > 0.02 ? this.lastBackingVocalsVol : 1 });
    }
  }

  onUnifiedGuideVolume(rawVal: string): void {
    const np = this.api.nowPlaying();
    const vol = Math.max(0, Math.min(1, Number(rawVal) / 100));
    if (!np || !Number.isFinite(vol)) return;
    if (np.playback_mode === 'midi' || this.quickGuideTarget() === 'melody') {
      this.trigger(np.playback_mode === 'midi' ? 'guide_vocal_volume' : 'melody_guide_volume', {
        volume: vol,
      });
    } else {
      this.trigger('guide_vocal_volume', { volume: vol });
    }
  }

  toggleQuickGuide(): void {
    const np = this.api.nowPlaying();
    if (!np) return;
    if (this.quickGuideTarget() === 'melody') {
      this.trigger(np.playback_mode === 'midi' ? 'guide_vocal_toggle' : 'melody_guide_toggle');
    } else {
      this.trigger('guide_vocal_toggle');
    }
  }

  setGuidePreference(pref: 'vocals' | 'melody'): void {
    const np = this.api.nowPlaying();
    const changed = this.guidePreference() !== pref;
    this.haptics.tap();
    this.guidePreference.set(pref);
    try {
      globalThis.localStorage?.setItem(GUIDE_PREF_STORAGE_KEY, pref);
    } catch {
      // ignore storage errors
    }
    if (!np || np.playback_mode !== 'audio' || !this.hasMelodyGuide()) return;
    const anyGuideActive = np.guide_vocal_active || Boolean(np.melody_guide_active);
    if (anyGuideActive && changed) {
      void this.api.sendCommand('guide_source_set', { source: pref });
    }
  }

  private startTicker(): void {
    if (this.ticker) return;
    this.ngZone.runOutsideAngular(() => {
      this.ticker = setInterval(() => {
        this.tickNow.set(Date.now());
      }, 500);
    });
  }

  private stopTicker(): void {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }
}
