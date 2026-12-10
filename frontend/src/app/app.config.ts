import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { RouteReuseStrategy, provideRouter } from '@angular/router';

import { routes } from './app.routes';
import { KantaRouteReuseStrategy } from './core/shell/kanta-route-reuse.strategy';

export { API_URL, setApiPort } from './core/api/api-config';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    { provide: RouteReuseStrategy, useClass: KantaRouteReuseStrategy },
    provideHttpClient(),
  ],
};
