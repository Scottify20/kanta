import { Injectable, computed, inject, signal } from '@angular/core';

import { AudioPlayerService } from '../audio/audio-player.service';

export interface PlaybackTransportSnapshot {
  isPlaying: boolean;
  transitioning: boolean;
  leadInActive: boolean;
  announcementActive: boolean;
  progressRatio: number;
  currentSeconds: number;
  durationSeconds: number;
  hasNext: boolean;
  hasPrevious: boolean;
  processing: boolean;
  processingPaused: boolean;
  willRestartOnPrevious?: boolean;
}

export interface PlaybackTransportHandlers {
  togglePlayback: () => Promise<void>;
  playNext: () => Promise<void>;
  playPrevious: () => Promise<void>;
  setPlaybackMode?: (mode: 'audio' | 'midi') => Promise<void>;
  playFirstQueued?: () => Promise<boolean>;
}

/**
 * Shared root transport bridge between PlayerControllerService (stage-scoped)
 * and MiniLyrics / global chrome so Play/Pause and progress bar state always match 1:1.
 */
@Injectable({ providedIn: 'root' })
export class PlaybackTransportService {
  private readonly audioPlayer = inject(AudioPlayerService);

  private readonly bound = signal(false);
  private readonly _isPlaying = signal(false);
  private readonly _transitioning = signal(false);
  private readonly _leadInActive = signal(false);
  private readonly _announcementActive = signal(false);
  private readonly _progressRatio = signal(0);
  private readonly _currentSeconds = signal(0);
  private readonly _durationSeconds = signal(0);
  private readonly _hasNext = signal(false);
  private readonly _hasPrevious = signal(false);
  private readonly _processing = signal(false);
  private readonly _processingPaused = signal(false);
  private readonly _willRestartOnPrevious = signal(false);

  private handlers: PlaybackTransportHandlers | null = null;

  readonly isBound = this.bound.asReadonly();

  readonly isPlaying = computed(() =>
    this.bound() ? this._isPlaying() : this.audioPlayer.isPlaying(),
  );

  readonly transitioning = computed(() =>
    this.bound() ? this._transitioning() : this.audioPlayer.transitioning(),
  );

  readonly leadInActive = computed(() => (this.bound() ? this._leadInActive() : false));
  readonly announcementActive = computed(() =>
    this.bound() ? this._announcementActive() : false,
  );

  readonly progressRatio = computed(() => {
    if (this.bound()) return this._progressRatio();
    const duration = this.audioPlayer.duration();
    if (!duration || duration <= 0) return 0;
    return Math.max(0, Math.min(1, this.audioPlayer.currentTime() / duration));
  });

  readonly currentSeconds = computed(() =>
    this.bound() ? this._currentSeconds() : this.audioPlayer.currentTime(),
  );

  readonly durationSeconds = computed(() =>
    this.bound() ? this._durationSeconds() : this.audioPlayer.duration(),
  );

  readonly hasNext = computed(() => this._hasNext());
  readonly hasPrevious = computed(() => this._hasPrevious());
  readonly processing = computed(() => this._processing());
  readonly processingPaused = computed(() => this._processingPaused());
  readonly willRestartOnPrevious = computed(() =>
    this.bound() ? this._willRestartOnPrevious() : this.audioPlayer.currentTime() > 3,
  );

  bind(handlers: PlaybackTransportHandlers): () => void {
    this.handlers = handlers;
    this.bound.set(true);
    return () => {
      if (this.handlers === handlers) {
        this.handlers = null;
        this.bound.set(false);
      }
    };
  }

  sync(snapshot: PlaybackTransportSnapshot): void {
    if (this._isPlaying() !== snapshot.isPlaying) this._isPlaying.set(snapshot.isPlaying);
    if (this._transitioning() !== snapshot.transitioning) {
      this._transitioning.set(snapshot.transitioning);
    }
    if (this._leadInActive() !== snapshot.leadInActive) {
      this._leadInActive.set(snapshot.leadInActive);
    }
    if (this._announcementActive() !== snapshot.announcementActive) {
      this._announcementActive.set(snapshot.announcementActive);
    }
    if (Math.abs(this._progressRatio() - snapshot.progressRatio) >= 0.0002 || snapshot.progressRatio === 0) {
      this._progressRatio.set(snapshot.progressRatio);
    }
    if (Math.abs(this._currentSeconds() - snapshot.currentSeconds) >= 0.02 || snapshot.currentSeconds === 0) {
      this._currentSeconds.set(snapshot.currentSeconds);
    }
    if (this._durationSeconds() !== snapshot.durationSeconds) {
      this._durationSeconds.set(snapshot.durationSeconds);
    }
    if (this._hasNext() !== snapshot.hasNext) this._hasNext.set(snapshot.hasNext);
    if (this._hasPrevious() !== snapshot.hasPrevious) this._hasPrevious.set(snapshot.hasPrevious);
    if (this._processing() !== snapshot.processing) this._processing.set(snapshot.processing);
    if (this._processingPaused() !== snapshot.processingPaused) {
      this._processingPaused.set(snapshot.processingPaused);
    }
    const nextRestart = Boolean(snapshot.willRestartOnPrevious);
    if (this._willRestartOnPrevious() !== nextRestart) {
      this._willRestartOnPrevious.set(nextRestart);
    }
  }

  async togglePlayback(): Promise<void> {
    if (this.handlers) {
      await this.handlers.togglePlayback();
      return;
    }
    if (this.audioPlayer.isPlaying()) {
      this.audioPlayer.pause();
    } else if (this.audioPlayer.hasMedia) {
      await this.audioPlayer.play();
    }
  }

  async playNext(): Promise<void> {
    if (this.handlers) {
      await this.handlers.playNext();
      return;
    }
    this.audioPlayer.trackNavigation.next('next');
  }

  async playPrevious(): Promise<void> {
    if (this.handlers) {
      await this.handlers.playPrevious();
      return;
    }
    this.audioPlayer.trackNavigation.next('previous');
  }

  async setPlaybackMode(mode: 'audio' | 'midi'): Promise<void> {
    if (this.handlers?.setPlaybackMode) {
      await this.handlers.setPlaybackMode(mode);
    }
  }

  async playFirstQueued(): Promise<boolean> {
    if (this.handlers?.playFirstQueued) {
      return this.handlers.playFirstQueued();
    }
    return false;
  }
}