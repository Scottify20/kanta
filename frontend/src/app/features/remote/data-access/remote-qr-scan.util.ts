import { decodeQR } from 'qr/decode.js';

export interface ParsedPartyQrTarget {
  token: string;
  origin: string | null;
  targetUrl: string | null;
  sameOrigin: boolean;
}

const BARE_TOKEN_RE = /^[A-Za-z0-9_-]{12,128}$/;
const URL_TOKEN_RE = /^[A-Za-z0-9_-]{6,128}$/;

interface NativeBarcodeDetector {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue?: string }>>;
}

type NativeBarcodeDetectorCtor = new (opts?: { formats?: string[] }) => NativeBarcodeDetector;

/**
 * Validates and extracts a Kanta Party Remote session target from a scanned QR code
 * or pasted session link/token. Rejects non-HTTP(S) schemes and unrelated QR payloads.
 */
export function parsePartyRemoteQrPayload(
  raw: string,
  currentOrigin?: string,
): ParsedPartyQrTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (BARE_TOKEN_RE.test(trimmed)) {
    return {
      token: trimmed,
      origin: null,
      targetUrl: null,
      sameOrigin: true,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const token = (parsed.searchParams.get('t') ?? '').trim();
  if (!URL_TOKEN_RE.test(token)) {
    return null;
  }

  return {
    token,
    origin: parsed.origin,
    targetUrl: parsed.toString(),
    sameOrigin: Boolean(currentOrigin && parsed.origin === currentOrigin),
  };
}

/**
 * Returns true only when live camera streaming (`getUserMedia`) is permitted by the browser.
 * Plain HTTP LAN origins (`http://192.168.x.x`) are not secure contexts and fall back to
 * native `<input capture>` camera capture.
 */
export function isLiveCameraScanSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  return Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia);
}

let sharedCanvas: HTMLCanvasElement | null = null;
let nativeDetectorCache: NativeBarcodeDetector | null | undefined;

function getNativeQrDetector(): NativeBarcodeDetector | null {
  if (nativeDetectorCache !== undefined) {
    return nativeDetectorCache;
  }
  const ctor = (globalThis as { BarcodeDetector?: NativeBarcodeDetectorCtor }).BarcodeDetector;
  if (!ctor) {
    nativeDetectorCache = null;
    return null;
  }
  try {
    nativeDetectorCache = new ctor({ formats: ['qr_code'] });
  } catch {
    nativeDetectorCache = null;
  }
  return nativeDetectorCache;
}

function getScratchCanvas(width: number, height: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  if (!sharedCanvas) {
    sharedCanvas = document.createElement('canvas');
  }
  if (sharedCanvas.width !== width) sharedCanvas.width = width;
  if (sharedCanvas.height !== height) sharedCanvas.height = height;
  return sharedCanvas;
}

function decodeRegionViaCanvas(
  source: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  maxDim: number,
): string | null {
  if (sw <= 0 || sh <= 0) return null;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  const canvas = getScratchCanvas(dw, dh);
  const ctx = canvas?.getContext('2d', { willReadFrequently: true });
  if (!canvas || !ctx) return null;

  ctx.clearRect(0, 0, dw, dh);
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);
  const imageData = ctx.getImageData(0, 0, dw, dh);

  try {
    const decoded = decodeQR(
      { width: dw, height: dh, data: imageData.data },
      { format: 'RGBA', effort: 2 },
    );
    return typeof decoded === 'string' && decoded.trim() ? decoded.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Attempts QR detection from a video frame or decoded image using hardware `BarcodeDetector`
 * when available, falling back to pure-JS `decodeQR` across downscaled/cropped passes.
 */
export async function decodeQrFromImageSource(
  source: CanvasImageSource,
  width: number,
  height: number,
  opts?: { maxDim?: number; cropCenter?: boolean },
): Promise<string | null> {
  if (width <= 0 || height <= 0) return null;

  const detector = getNativeQrDetector();
  if (detector) {
    try {
      const hits = await detector.detect(source);
      for (const hit of hits) {
        const val = hit.rawValue?.trim();
        if (val) return val;
      }
    } catch {
      // Fall through to bundled pure-JS decoder
    }
  }

  const maxDim = opts?.maxDim ?? 640;
  const fullHit = decodeRegionViaCanvas(source, 0, 0, width, height, maxDim);
  if (fullHit) return fullHit;

  if (opts?.cropCenter) {
    const side = Math.round(Math.min(width, height) * 0.65);
    if (side > 32) {
      const sx = Math.max(0, Math.round((width - side) / 2));
      const sy = Math.max(0, Math.round((height - side) / 2));
      return decodeRegionViaCanvas(source, sx, sy, side, side, 900);
    }
  }

  return null;
}

function loadImageElementFromFile(file: File): Promise<{
  source: HTMLImageElement;
  width: number;
  height: number;
  release: () => void;
}> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        release: () => URL.revokeObjectURL(url),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read selected image.'));
    };
    img.src = url;
  });
}

/**
 * Decodes a QR code locally from a captured camera photo or gallery image file.
 */
export async function decodeQrFromImageFile(file: File): Promise<string | null> {
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(file);
      return await decodeQrFromImageSource(bitmap, bitmap.width, bitmap.height, {
        maxDim: 1024,
        cropCenter: true,
      });
    } catch {
      // Fallback to HTMLImageElement below for browsers with unsupported EXIF/HEIC bitmaps
    } finally {
      bitmap?.close();
    }
  }

  const loaded = await loadImageElementFromFile(file);
  try {
    return await decodeQrFromImageSource(loaded.source, loaded.width, loaded.height, {
      maxDim: 1024,
      cropCenter: true,
    });
  } finally {
    loaded.release();
  }
}
