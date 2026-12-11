import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import {
  LucideBug,
  LucideCheck,
  LucideCode,
  LucideCopy,
  LucideExternalLink,
  LucideInfo,
  LucidePlay,
  LucideRotateCcw,
  LucideShield,
} from '@lucide/angular';

import { Tooltip } from '../../../../shared/directives/tooltip.directive';
import { SetupService } from '../../../../core/api/setup.service';
import { SplashScreenService } from '../../../../core/shell/splash-screen.service';
import { ToastService } from '../../../../core/shell/toast.service';

interface AppRuntimeInfo {
  appName: string;
  appVersion: string;
  identifier: string;
  tauriVersion: string;
  os: string;
  arch: string;
  debug: boolean;
}

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

const APP_LINKS = {
  repo: 'https://github.com/Scottify20/kanta',
  issues: 'https://github.com/Scottify20/kanta/issues',
  releases: 'https://github.com/Scottify20/kanta/releases',
  creatorProfile: 'https://github.com/Scottify20',
} as const;

const OPEN_SOURCE_STACK: readonly { name: string; role: string }[] = [
  { name: 'Angular', role: 'UI Framework' },
  { name: 'Tauri', role: 'Desktop Shell' },
  { name: 'FastAPI', role: 'Local Audio Backend' },
  { name: 'Audio-Separator / Demucs', role: 'AI Stem Separation' },
  { name: 'Signalsmith Stretch', role: 'Real-Time Pitch & Formant DSP' },
  { name: '@braccato/core', role: 'Synced Lyrics Renderer' },
  { name: 'SwiftF0', role: 'Vocal Pitch Tracking' },
  { name: 'SpessaSynth', role: 'MIDI / SF2 Synth' },
  { name: 'nnnoiseless (RNNoise)', role: '48 kHz Vocal Denoiser' },
  { name: 'Lucide', role: 'Iconography' },
];

function getTauriInternals(): TauriInternals | null {
  if (typeof globalThis === 'undefined') return null;
  const raw = (globalThis as unknown as { __TAURI_INTERNALS__?: TauriInternals })
    .__TAURI_INTERNALS__;
  return raw && typeof raw.invoke === 'function' ? raw : null;
}

function formatOsLabel(os: string): string {
  const lower = os.toLowerCase();
  if (lower === 'windows') return 'Windows';
  if (lower === 'macos') return 'macOS';
  if (lower === 'linux') return 'Linux';
  if (lower === 'android') return 'Android';
  return os || 'Desktop';
}

@Component({
  selector: 'app-about-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Tooltip,
    LucideBug,
    LucideCheck,
    LucideCode,
    LucideCopy,
    LucideExternalLink,
    LucideInfo,
    LucidePlay,
    LucideRotateCcw,
    LucideShield,
  ],
  templateUrl: './about-panel.html',
  styleUrl: './about-panel.scss',
})
export class AboutPanel implements OnInit {
  /** Optional active inference accelerator label passed from Settings for diagnostics copy. */
  readonly acceleratorLabel = input('');

  private readonly splash = inject(SplashScreenService);
  private readonly toast = inject(ToastService);
  protected readonly setup = inject(SetupService);

  readonly links = APP_LINKS;
  readonly stack = OPEN_SOURCE_STACK;
  readonly isTauri = getTauriInternals() !== null;

  /** Bundled locally in frontend/src/assets/Scottify20.jpg (served at assets/Scottify20.jpg). */
  readonly creatorAvatarSrc = 'assets/Scottify20.jpg';
  readonly avatarFailed = signal(false);
  readonly copiedDiagnostics = signal(false);

  readonly runtimeInfo = signal<AppRuntimeInfo>({
    appName: 'Kanta',
    appVersion: '0.1.0',
    identifier: 'com.scottify20.kanta',
    tauriVersion: '',
    os: typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent) ? 'windows' : 'web',
    arch: '',
    debug: false,
  });

  readonly versionDisplay = computed(() => `v${this.runtimeInfo().appVersion}`);

  readonly buildBadge = computed(() => {
    const info = this.runtimeInfo();
    if (!this.isTauri) return 'Web Preview';
    return info.debug ? 'Dev Build' : 'Desktop Release';
  });

  readonly runtimeDisplay = computed(() => {
    const info = this.runtimeInfo();
    if (!this.isTauri) return 'Browser Runtime';
    return info.tauriVersion ? `Tauri v${info.tauriVersion}` : 'Tauri Desktop';
  });

  readonly platformDisplay = computed(() => {
    const info = this.runtimeInfo();
    const os = formatOsLabel(info.os);
    return info.arch ? `${os} (${info.arch})` : os;
  });

  readonly acceleratorDisplay = computed(() => this.acceleratorLabel().trim() || 'Local / Auto');

  rerunSetup(): void {
    this.setup.reopen();
  }

  ngOnInit(): void {
    void this.loadRuntimeInfo();
  }

  private async loadRuntimeInfo(): Promise<void> {
    const tauri = getTauriInternals();
    if (!tauri) return;
    try {
      const info = await tauri.invoke<AppRuntimeInfo>('app_runtime_info');
      if (info) this.runtimeInfo.set(info);
    } catch {
      // Keep sensible fallback metadata if native command is unavailable.
    }
  }

  previewSplash(): void {
    this.splash.preview(2600);
  }

  async openExternal(url: string): Promise<void> {
    const tauri = getTauriInternals();
    if (tauri) {
      try {
        await tauri.invoke('open_external_url', { url });
        return;
      } catch {
        // Fall back to standard window.open if command fails.
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async copyDiagnostics(): Promise<void> {
    const info = this.runtimeInfo();
    const lines = [
      `App: ${info.appName} v${info.appVersion} (${this.buildBadge()})`,
      `Identifier: ${info.identifier}`,
      `Runtime: ${this.runtimeDisplay()}`,
      `Platform: ${this.platformDisplay()}`,
      ...(this.acceleratorLabel() ? [`Accelerator: ${this.acceleratorLabel()}`] : []),
      `Repository: ${APP_LINKS.repo}`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      this.copiedDiagnostics.set(true);
      this.toast.success('System & app info copied.', undefined, { category: 'error' });
      setTimeout(() => this.copiedDiagnostics.set(false), 2000);
    } catch {
      this.toast.error('Could not copy diagnostics to clipboard.');
    }
  }
}