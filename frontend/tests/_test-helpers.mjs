import { ɵChangeDetectionScheduler, ɵEffectScheduler } from '@angular/core';

export const TEST_SCHEDULER_PROVIDER = [
  {
    provide: ɵChangeDetectionScheduler,
    useValue: { notify() {}, runningTick: false },
  },
  {
    provide: ɵEffectScheduler,
    useValue: {
      add() {},
      remove() {},
      flush() {},
      schedule() {},
    },
  },
];
