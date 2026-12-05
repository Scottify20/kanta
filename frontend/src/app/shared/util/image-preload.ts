const MAX_DECODED_CACHE = 24;

const decodedCache = new Map<string, HTMLImageElement>();
const readyUrls = new Set<string>();
const inFlight = new Map<string, Promise<void>>();

function touchDecoded(url: string, img: HTMLImageElement): void {
  decodedCache.delete(url);
  decodedCache.set(url, img);
  readyUrls.add(url);
  while (decodedCache.size > MAX_DECODED_CACHE) {
    const oldest = decodedCache.keys().next().value;
    if (oldest !== undefined) decodedCache.delete(oldest);
  }
}

export function isImageReady(url: string | null | undefined): boolean {
  return !!url && (decodedCache.has(url) || readyUrls.has(url));
}

export function markImageReady(url: string | null | undefined): void {
  if (url) readyUrls.add(url);
}

/** Downloads and decodes an image in the background so it paints on Frame 0 with zero flash. */
export function preloadImage(url: string | null | undefined): Promise<void> {
  if (!url || typeof Image === 'undefined') return Promise.resolve();

  const cached = decodedCache.get(url);
  if (cached) {
    touchDecoded(url, cached);
    return Promise.resolve();
  }

  const pending = inFlight.get(url);
  if (pending) return pending;

  const task = new Promise<void>((resolve) => {
    const img = new Image();
    img.decoding = 'async';

    const finish = (ok: boolean): void => {
      img.onload = null;
      img.onerror = null;
      if (ok) {
        const finalize = (): void => {
          touchDecoded(url, img);
          inFlight.delete(url);
          resolve();
        };
        if (typeof img.decode === 'function') {
          img.decode().then(finalize, finalize);
        } else {
          finalize();
        }
      } else {
        inFlight.delete(url);
        resolve();
      }
    };

    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    img.src = url;

    if (img.complete && img.naturalWidth > 0) {
      finish(true);
    }
  });

  inFlight.set(url, task);
  return task;
}