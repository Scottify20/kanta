import { Routes } from '@angular/router';

export const routes: Routes = [
  { path: '', pathMatch: 'full', children: [] },
  {
    path: 'catalog',
    loadComponent: () => import('./features/catalog/catalog').then((module) => module.Catalog),
  },
  { path: 'library', redirectTo: 'catalog', pathMatch: 'full' },
  {
    path: 'settings',
    loadComponent: () => import('./features/settings/settings').then((module) => module.Settings),
  },
  {
    path: 'logs',
    loadComponent: () => import('./features/logs/logs').then((module) => module.Logs),
  },
  { path: '**', redirectTo: '' },
];
