import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  afterNextRender,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import {
  LucideCamera,
  LucideImage,
  LucideLink2,
  LucideQrCode,
  LucideX,
} from '@lucide/angular';

import { RemoteApiService } from '../../data-access/remote-api.service';
import { RemoteHapticsService } from '../../data-access/remote-haptics.service';
import { RemoteSheetLockService } from '../../data-access/remote-sheet-lock.service';
import {
  decodeQrFromImageFile,
  decodeQrFromImageSource,
  isLiveCameraScanSupported,
} from '../../data-access/remote-qr-scan.util';

@Component({
  selector: 'app-remote-qr-scanner',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LucideCamera, LucideImage, LucideLink2, LucideQrCode, LucideX],
  template: `
    <div class="sheet-backdrop" role="presentation" (click)="close()">
      <section
        class="sheet-surface"
        role="dialog"
        aria-modal="true"
        aria-labelledby="remote-qr-scan-title"
        (click)="$event.stopPropagation()"
      >
        <div class="sheet-handle" aria-hidden="true"></div>

        <header class="sheet-head">
          <div class="head-copy">
            <h2 id="remote-qr-scan-title">Rescan QR code</h2>
            <p>Scan the QR code shown on the Kanta screen to rejoin the party.</p>
          </div>
          <button type="button" class="close-btn" aria-label="Close scanner" (click)="close()">
            <svg lucideX [size]="18" aria-hidden="true"></svg>
          </button>
        </header>

        <div class="sheet-body">
          @if (liveSupported && !cameraError()) {
            <div class="camera-frame" [class.is-ready]="cameraReady()">
              <video #videoEl playsinline muted autoplay></video>
              <div class="scan-reticle" aria-hidden="true">
                <i class="corner tl"></i>
                <i class="corner tr"></i>
                <i class="corner bl"></i>
                <i class="corner br"></i>
              </div>
              @if (!cameraReady()) {
                <span class="camera-status">Starting camera…</span>
              }
            </div>
          } @else {
            <div class="hint-card">
              <div class="hint-icon" aria-hidden="true">
                <svg lucideQrCode [size]="24"></svg>
              </div>
              <p class="hint-copy">
                @if (cameraError()) {
                  {{ cameraError() }}
                } @else {
                  Snap a quick photo of Kanta’s QR code with your camera, or point your phone’s
                  Camera app directly at the screen.
                }
              </p>
            </div>
          }

          @if (errorMessage()) {
            <div class="error-banner" role="alert">{{ errorMessage() }}</div>
          }

          <div class="capture-actions">
            <input
              #cameraInput
              type="file"
              accept="image/*"
              capture="environment"
              class="sr-file-input"
              aria-hidden="true"
              tabindex="-1"
              (change)="onFilePicked($event)"
            />
            <input
              #galleryInput
              type="file"
              accept="image/*"
              class="sr-file-input"
              aria-hidden="true"
              tabindex="-1"
              (change)="onFilePicked($event)"
            />

            <button
              type="button"
              class="primary-scan-btn"
              [disabled]="busy()"
              (click)="openCameraFilePicker()"
            >
              <svg lucideCamera [size]="18" aria-hidden="true"></svg>
              <span>{{ busy() ? 'Checking QR code…' : 'Open camera to scan QR' }}</span>
            </button>

            <button
              type="button"
              class="secondary-scan-btn"
              [disabled]="busy()"
              (click)="openGalleryFilePicker()"
            >
              <svg lucideImage [size]="16" aria-hidden="true"></svg>
              <span>Choose photo from library</span>
            </button>
          </div>

          <form class="paste-form" (submit)="submitManual($event)">
            <label class="paste-label" for="remote-qr-paste">
              <svg lucideLink2 [size]="14" aria-hidden="true"></svg>
              <span>Or paste Party Remote link / code</span>
            </label>
            <div class="paste-row">
              <input
                id="remote-qr-paste"
                type="url"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                enterkeyhint="go"
                placeholder="http://192.168.x.x:8040/remote?t=..."
                [value]="manualValue()"
                (input)="manualValue.set($any($event.target).value)"
              />
              <button
                type="submit"
                class="connect-btn"
                [disabled]="busy() || !manualValue().trim()"
              >
                Connect
              </button>
            </div>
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
      gap: 0.9rem;
      padding: 0.25rem 1.2rem 1.25rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      touch-action: pan-y;
      -webkit-overflow-scrolling: touch;
    }

    .camera-frame {
      position: relative;
      width: min(17.5rem, 100%);
      aspect-ratio: 1;
      margin: 0 auto;
      border-radius: 1.15rem;
      overflow: hidden;
      background: rgba(8, 11, 16, 0.9);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
      display: grid;
      place-items: center;

      video {
        width: 100%;
        height: 100%;
        object-fit: cover;
        opacity: 0;
        transition: opacity 200ms var(--ease-out);
      }

      &.is-ready video {
        opacity: 1;
      }
    }

    .camera-status {
      position: absolute;
      font-size: 0.82rem;
      font-weight: 600;
      color: rgba(255, 255, 255, 0.65);
    }

    .scan-reticle {
      position: absolute;
      inset: 16%;
      pointer-events: none;
    }

    .corner {
      position: absolute;
      width: 1.4rem;
      height: 1.4rem;
      border-color: #6fd3e3;
      border-style: solid;
      border-width: 0;
      border-radius: 0.25rem;

      &.tl {
        top: 0;
        left: 0;
        border-top-width: 3px;
        border-left-width: 3px;
      }

      &.tr {
        top: 0;
        right: 0;
        border-top-width: 3px;
        border-right-width: 3px;
      }

      &.bl {
        bottom: 0;
        left: 0;
        border-bottom-width: 3px;
        border-left-width: 3px;
      }

      &.br {
        bottom: 0;
        right: 0;
        border-bottom-width: 3px;
        border-right-width: 3px;
      }
    }

    .hint-card {
      display: flex;
      align-items: center;
      gap: 0.85rem;
      padding: 0.95rem 1rem;
      border-radius: 1.05rem;
      background: rgba(255, 255, 255, 0.06);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
    }

    .hint-icon {
      display: grid;
      place-items: center;
      width: 2.85rem;
      height: 2.85rem;
      border-radius: 0.85rem;
      background: rgba(111, 211, 227, 0.14);
      color: #6fd3e3;
      flex-shrink: 0;
    }

    .hint-copy {
      margin: 0;
      font-size: 0.84rem;
      line-height: 1.42;
      color: rgba(255, 255, 255, 0.78);
    }

    .error-banner {
      padding: 0.7rem 0.9rem;
      border-radius: 0.9rem;
      background: rgba(242, 114, 114, 0.16);
      box-shadow: inset 0 0 0 1px rgba(242, 114, 114, 0.34);
      color: #ffd0d0;
      font-size: 0.82rem;
      font-weight: 600;
      line-height: 1.4;
    }

    .capture-actions {
      display: grid;
      gap: 0.55rem;
    }

    .sr-file-input {
      position: absolute;
      width: 1px;
      height: 1px;
      opacity: 0;
      pointer-events: none;
    }

    .primary-scan-btn,
    .secondary-scan-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      min-height: 3.1rem;
      padding: 0 1.15rem;
      border: 0;
      border-radius: 99rem;
      font: inherit;
      font-size: 0.9rem;
      font-weight: 650;
      color: #fff;
      cursor: pointer;
      transition: transform 140ms var(--ease-out), opacity 150ms ease;

      &:active:not(:disabled) {
        transform: scale(0.97);
      }

      &:disabled {
        opacity: 0.55;
        cursor: default;
      }
    }

    .primary-scan-btn {
      background: var(--liquid-glass-cta);
      box-shadow: var(--liquid-glass-cta-sheen);
    }

    .secondary-scan-btn {
      background: rgba(255, 255, 255, 0.09);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16);
      color: rgba(255, 255, 255, 0.9);
      font-size: 0.85rem;
    }

    .paste-form {
      display: grid;
      gap: 0.45rem;
      padding-top: 0.25rem;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }

    .paste-label {
      display: inline-flex;
      align-items: center;
      gap: 0.38rem;
      font-size: 0.78rem;
      font-weight: 620;
      color: rgba(255, 255, 255, 0.62);
    }

    .paste-row {
      display: flex;
      align-items: stretch;
      gap: 0.45rem;

      input {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 3rem;
        padding: 0 0.85rem;
        border: 0;
        border-radius: 0.9rem;
        background: rgba(10, 14, 20, 0.56);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
        color: #fff;
        font: inherit;
        font-size: 16px;

        &::placeholder {
          color: rgba(255, 255, 255, 0.36);
        }
      }
    }

    .connect-btn {
      min-height: 3rem;
      padding: 0 1rem;
      border: 0;
      border-radius: 0.9rem;
      background: rgba(255, 255, 255, 0.14);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2);
      color: #fff;
      font: inherit;
      font-size: 0.86rem;
      font-weight: 660;
      cursor: pointer;
      flex-shrink: 0;
      transition: transform 140ms var(--ease-out), opacity 150ms ease;

      &:active:not(:disabled) {
        transform: scale(0.96);
      }

      &:disabled {
        opacity: 0.42;
        cursor: default;
      }
    }
  `,
})
export class RemoteQrScanner {
  readonly api = inject(RemoteApiService);
  private readonly haptics = inject(RemoteHapticsService);
  private readonly scrollLock = inject(RemoteSheetLockService);
  private readonly ngZone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);

  readonly liveSupported = isLiveCameraScanSupported();
  readonly cameraReady = signal(false);
  readonly cameraError = signal('');
  readonly errorMessage = signal('');
  readonly busy = signal(false);
  readonly manualValue = signal('');

  private readonly videoEl = viewChild<ElementRef<HTMLVideoElement>>('videoEl');
  private readonly cameraInputEl = viewChild<ElementRef<HTMLInputElement>>('cameraInput');
  private readonly galleryInputEl = viewChild<ElementRef<HTMLInputElement>>('galleryInput');

  private mediaStream: MediaStream | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private scanInFlight = false;
  private readonly releaseLock: () => void;

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      this.stopCamera();
    } else if (this.liveSupported && !this.destroyed && !this.busy() && !this.mediaStream) {
      void this.startCamera();
    }
  };

  constructor() {
    this.releaseLock = this.scrollLock.acquire();

    afterNextRender(() => {
      if (this.liveSupported) {
        void this.startCamera();
      }
    });

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.stopCamera();
      this.releaseLock();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
      }
    });
  }

  close(): void {
    this.haptics.tap();
    this.stopCamera();
    this.api.closeQrScanner();
  }

  openCameraFilePicker(): void {
    this.haptics.tap();
    this.errorMessage.set('');
    this.cameraInputEl()?.nativeElement.click();
  }

  openGalleryFilePicker(): void {
    this.haptics.tap();
    this.errorMessage.set('');
    this.galleryInputEl()?.nativeElement.click();
  }

  async onFilePicked(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (input) input.value = '';
    if (!file || this.busy()) return;

    this.busy.set(true);
    this.errorMessage.set('');
    try {
      const payload = await decodeQrFromImageFile(file);
      if (!payload) {
        this.haptics.warning();
        this.errorMessage.set(
          'No QR code detected in that photo. Move closer to the Kanta screen and try again.',
        );
        return;
      }
      await this.handleDecodedPayload(payload);
    } catch {
      this.haptics.warning();
      this.errorMessage.set('Could not read that image. Try capturing the QR code again.');
    } finally {
      this.busy.set(false);
    }
  }

  async submitManual(event: Event): Promise<void> {
    event.preventDefault();
    const raw = this.manualValue().trim();
    if (!raw || this.busy()) return;
    this.haptics.tap();
    await this.handleDecodedPayload(raw);
  }

  private async handleDecodedPayload(raw: string): Promise<void> {
    this.busy.set(true);
    this.errorMessage.set('');
    try {
      const res = await this.api.applyScannedQrPayload(raw);
      if (!res.ok) {
        this.haptics.warning();
        this.errorMessage.set(
          res.error || 'Could not reconnect with that QR code. Scan the latest code on Kanta.',
        );
      }
    } finally {
      this.busy.set(false);
    }
  }

  private async startCamera(): Promise<void> {
    if (!this.liveSupported || this.destroyed || this.mediaStream) return;
    this.cameraError.set('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 1280 },
        },
      });
      if (this.destroyed) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.mediaStream = stream;
      const video = this.videoEl()?.nativeElement;
      if (!video) {
        this.stopCamera();
        return;
      }
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      this.cameraReady.set(true);
      this.scheduleNextScan();
    } catch {
      this.cameraReady.set(false);
      this.cameraError.set(
        'Camera preview unavailable. Tap below to capture Kanta’s QR code or paste the link.',
      );
    }
  }

  private stopCamera(): void {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    this.cameraReady.set(false);
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }
    const video = this.videoEl()?.nativeElement;
    if (video) {
      video.srcObject = null;
    }
  }

  private scheduleNextScan(): void {
    if (this.destroyed || !this.mediaStream) return;
    this.ngZone.runOutsideAngular(() => {
      this.scanTimer = setTimeout(() => {
        this.scanTimer = null;
        void this.scanLiveFrame();
      }, 220);
    });
  }

  private async scanLiveFrame(): Promise<void> {
    if (this.destroyed || !this.mediaStream || this.scanInFlight || this.busy()) {
      this.scheduleNextScan();
      return;
    }
    const video = this.videoEl()?.nativeElement;
    if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      this.scheduleNextScan();
      return;
    }

    this.scanInFlight = true;
    try {
      const payload = await decodeQrFromImageSource(
        video,
        video.videoWidth,
        video.videoHeight,
        { maxDim: 640 },
      );
      if (payload && !this.destroyed) {
        this.ngZone.run(() => {
          this.stopCamera();
          void this.handleDecodedPayload(payload);
        });
        return;
      }
    } finally {
      this.scanInFlight = false;
    }
    this.scheduleNextScan();
  }
}
