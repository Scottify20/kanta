import { ApplicationConfig, ErrorHandler, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { RouteReuseStrategy, provideRouter } from '@angular/router';

import { routes } from './app.routes';
import { KantaRouteReuseStrategy } from './core/shell/kanta-route-reuse.strategy';

export { API_URL, setApiPort } from './core/api/api-config';

const BENIGN_RESIZE_OBSERVER_RE =
  /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i;

function isBenignResizeObserverError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return typeof error === 'string' && BENIGN_RESIZE_OBSERVER_RE.test(error);
  }
  const errObj = error as { message?: unknown; cause?: unknown };
  if (typeof errObj.message === 'string' && BENIGN_RESIZE_OBSERVER_RE.test(errObj.message)) {
    return true;
  }
  return errObj.cause ? isBenignResizeObserverError(errObj.cause) : false;
}

class KantaErrorHandler extends ErrorHandler {
  override handleError(error: unknown): void {
    if (isBenignResizeObserverError(error)) return;
    super.handleError(error);
  }
}

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    { provide: ErrorHandler, useClass: KantaErrorHandler },
    provideRouter(routes),
    { provide: RouteReuseStrategy, useClass: KantaRouteReuseStrategy },
    provideHttpClient(),
  ],
};
