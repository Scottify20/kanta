import { DestroyRef, Injectable, inject } from '@angular/core';

import { API_URL } from './api-config';

export type ClientLogLevel = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';

export interface ClientLogPayload {
  level: ClientLogLevel;
  source: string;
  category?: string;
  message: string;
  ts: number;
}

const FLUSH_DELAY_MS = 400;
const FLUSH_BATCH_SIZE = 20;
const MAX_PENDING = 100;
const MAX_BATCH_SEND = 50;
const MAX_MESSAGE_CHARS = 4000;

const STRUCTURED_TAG_RE = /^\[([A-Za-z0-9_.\- /]{2,32})\]\s*/;

const IGNORED_PATTERNS: readonly RegExp[] = [
  /Angular is running in development mode/i,
  /\/api\/logs\b/i,
  /\[vite\]/i,
  /Download the .* DevTools/i,
  /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i,
];

function safeSerializeArg(arg: unknown): string {
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  if (typeof arg === 'string') return arg;
  if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') {
    return String(arg);
  }
  if (arg instanceof Error) {
    const header = `${arg.name || 'Error'}: ${arg.message}`;
    if (!arg.stack) return header;
    const stackLines = arg.stack
      .split(/\r?\n/)
      .slice(0, 6)
      .map((l) => l.trimEnd())
      .join('\n');
    return stackLines.includes(arg.message) ? stackLines : `${header}\n${stackLines}`;
  }
  if (typeof arg === 'object') {
    const obj = arg as Record<string, unknown>;
    // Compact HttpErrorResponse-like objects cleanly instead of dumping huge Angular internals.
    if (typeof obj['status'] === 'number' && typeof obj['url'] === 'string') {
      const inner = obj['error'];
      const detail =
        inner && typeof inner === 'object' && 'detail' in inner
          ? String((inner as Record<string, unknown>)['detail'])
          : typeof inner === 'string'
            ? inner
            : String(obj['statusText'] ?? obj['message'] ?? '');
      return `HTTP ${obj['status']} ${obj['url']}${detail ? ` — ${detail}` : ''}`;
    }
    try {
      const seen = new WeakSet<object>();
      const json = JSON.stringify(obj, (_key, value: unknown) => {
        if (typeof value === 'object' && value !== null) {
          if (seen.has(value)) return '[Circular]';
          seen.add(value);
        }
        return value;
      });
      return json.length > 600 ? `${json.slice(0, 600)}…` : json;
    } catch {
      return Object.prototype.toString.call(arg);
    }
  }
  return String(arg);
}

function formatArgs(args: readonly unknown[]): string {
  const joined = args.map(safeSerializeArg).join(' ').trim();
  return joined.length > MAX_MESSAGE_CHARS ? `${joined.slice(0, MAX_MESSAGE_CHARS)}…` : joined;
}

function inferCategory(source: string, message: string): string {
  const combined = `${source} ${message.slice(0, 160)}`.toLowerCase();
  if (/\b(?:lyric|ttml|lrc|blyrics|translit|auto-?sync)\b/.test(combined)) return 'lyrics';
  if (/\b(?:midi|soundfont|sf2|sf3|melody|spessa|kar)\b/.test(combined)) return 'midi';
  if (/\b(?:audio|stem|vocal|pitch|mic|replaygain|audiocontext|worklet|playback)\b/.test(combined)) {
    return 'audio';
  }
  if (/\b(?:library|catalog|artist|album|cover|metadata|playlist|search)\b/.test(combined)) {
    return 'library';
  }
  if (/\b(?:queue|upload|archive|batch)\b/.test(combined)) return 'queue';
  if (/\bhttp\s+\d{3}\b|\/api\//.test(combined)) return 'api';
  return 'ui';
}

function extractSource(defaultSource: string, message: string): string {
  const match = STRUCTURED_TAG_RE.exec(message);
  if (!match) return defaultSource;
  const slug = match[1].trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  return slug ? `ui.${slug}` : defaultSource;
}

/**
 * Forwards high-signal frontend logs (warnings, errors, uncaught exceptions, unhandled
 * rejections, and structured `[Tag]` diagnostics) to the backend developer log buffer.
 */
@Injectable({ providedIn: 'root' })
export class ClientLogBridgeService {
  private readonly destroyRef = inject(DestroyRef);

  private installed = false;
  private pending: ClientLogPayload[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private suppressedWindowStart = 0;
  private sentInWindow = 0;

  private origWarn: ((...args: unknown[]) => void) | null = null;
  private origError: ((...args: unknown[]) => void) | null = null;
  private origInfo: ((...args: unknown[]) => void) | null = null;
  private origLog: ((...args: unknown[]) => void) | null = null;

  private readonly onWindowError = (event: ErrorEvent): void => {
    const location = event.filename
      ? ` (${event.filename.split('/').pop()}:${event.lineno}:${event.colno})`
      : '';
    const detail = event.error instanceof Error
      ? safeSerializeArg(event.error)
      : `${event.message || 'Uncaught error'}${location}`;
    this.enqueue('ERROR', 'ui.error', detail);
  };

  private readonly onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    const detail = `Unhandled rejection: ${safeSerializeArg(event.reason)}`;
    this.enqueue('ERROR', 'ui.promise', detail);
  };

  private readonly onPageHide = (): void => {
    this.flush(true);
  };

  constructor() {
    this.destroyRef.onDestroy(() => this.uninstall());
  }

  install(): void {
    if (this.installed || typeof window === 'undefined') return;
    if (window.location?.pathname?.startsWith('/logs')) return;

    this.installed = true;

    this.origWarn = console.warn.bind(console);
    this.origError = console.error.bind(console);
    this.origInfo = console.info.bind(console);
    this.origLog = console.log.bind(console);

    console.warn = (...args: unknown[]): void => {
      this.origWarn?.(...args);
      this.captureConsole('WARNING', 'ui.warn', args, false);
    };

    console.error = (...args: unknown[]): void => {
      this.origError?.(...args);
      this.captureConsole('ERROR', 'ui.error', args, false);
    };

    console.info = (...args: unknown[]): void => {
      this.origInfo?.(...args);
      this.captureConsole('INFO', 'ui.info', args, true);
    };

    console.log = (...args: unknown[]): void => {
      this.origLog?.(...args);
      this.captureConsole('DEBUG', 'ui.log', args, true);
    };

    window.addEventListener('error', this.onWindowError);
    window.addEventListener('unhandledrejection', this.onUnhandledRejection);
    window.addEventListener('pagehide', this.onPageHide);
  }

  uninstall(): void {
    if (!this.installed || typeof window === 'undefined') return;
    this.installed = false;

    if (this.origWarn) console.warn = this.origWarn;
    if (this.origError) console.error = this.origError;
    if (this.origInfo) console.info = this.origInfo;
    if (this.origLog) console.log = this.origLog;

    this.origWarn = null;
    this.origError = null;
    this.origInfo = null;
    this.origLog = null;

    window.removeEventListener('error', this.onWindowError);
    window.removeEventListener('unhandledrejection', this.onUnhandledRejection);
    window.removeEventListener('pagehide', this.onPageHide);

    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush(true);
  }

  debug(source: string, message: string, category?: string): void {
    this.enqueue('DEBUG', source.startsWith('ui.') ? source : `ui.${source}`, message, category);
  }

  info(source: string, message: string, category?: string): void {
    this.enqueue('INFO', source.startsWith('ui.') ? source : `ui.${source}`, message, category);
  }

  warn(source: string, message: string, category?: string): void {
    this.enqueue('WARNING', source.startsWith('ui.') ? source : `ui.${source}`, message, category);
  }

  error(source: string, message: string, category?: string): void {
    this.enqueue('ERROR', source.startsWith('ui.') ? source : `ui.${source}`, message, category);
  }

  private captureConsole(
    level: ClientLogLevel,
    defaultSource: string,
    args: readonly unknown[],
    requireStructuredTag: boolean,
  ): void {
    if (!args.length) return;
    const message = formatArgs(args);
    if (!message) return;
    if (requireStructuredTag && !STRUCTURED_TAG_RE.test(message)) return;
    if (IGNORED_PATTERNS.some((re) => re.test(message))) return;

    const source = extractSource(defaultSource, message);
    this.enqueue(level, source, message);
  }

  private enqueue(
    level: ClientLogLevel,
    source: string,
    message: string,
    category?: string,
  ): void {
    const cleanMsg = message.trim();
    if (!cleanMsg || IGNORED_PATTERNS.some((re) => re.test(cleanMsg))) return;

    // Rate-limit runaway render/error loops to at most 40 client entries per second.
    const now = Date.now();
    if (now - this.suppressedWindowStart >= 1000) {
      this.suppressedWindowStart = now;
      this.sentInWindow = 0;
    }
    if (this.sentInWindow >= 40) return;
    this.sentInWindow += 1;

    this.pending.push({
      level,
      source: source.slice(0, 80),
      category: category || inferCategory(source, cleanMsg),
      message: cleanMsg.slice(0, MAX_MESSAGE_CHARS),
      ts: now / 1000,
    });
    if (this.pending.length > MAX_PENDING) {
      this.pending = this.pending.slice(-MAX_PENDING);
    }

    if (this.pending.length >= FLUSH_BATCH_SIZE) {
      this.flush(false);
      return;
    }

    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flush(false);
      }, FLUSH_DELAY_MS);
    }
  }

  private flush(keepalive: boolean): void {
    if (!this.pending.length || (this.flushing && !keepalive)) return;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const batch = this.pending.splice(0, MAX_BATCH_SEND);
    const body = JSON.stringify({ entries: batch });

    if (keepalive && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      try {
        const blob = new Blob([body], { type: 'application/json' });
        navigator.sendBeacon(`${API_URL}/api/logs/client`, blob);
        return;
      } catch {
        // Fall through to fetch
      }
    }

    this.flushing = true;
    void fetch(`${API_URL}/api/logs/client`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive,
    })
      .catch(() => undefined)
      .finally(() => {
        this.flushing = false;
        if (this.pending.length > 0 && this.flushTimer === null) {
          this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            this.flush(false);
          }, FLUSH_DELAY_MS);
        }
      });
  }
}