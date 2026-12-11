import { provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';

import { RemoteApp } from './app/features/remote/remote';

bootstrapApplication(RemoteApp, {
  providers: [provideZonelessChangeDetection()],
}).catch((err: unknown) => {
  console.error('Kanta Party Remote failed to start:', err);
});
