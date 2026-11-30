import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { RouteReuseStrategy, provideRouter } from '@angular/router';

import { routes } from './app.routes';
import { KantaRouteReuseStrategy } from './shared/routing/kanta-route-reuse.strategy';

export let API_URL = 'http://127.0.0.1:8004';

export function setApiPort(port: number): void {
  API_URL = `http://127.0.0.1:${port}`;
}

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    { provide: RouteReuseStrategy, useClass: KantaRouteReuseStrategy },
    provideHttpClient(),
  ],
};