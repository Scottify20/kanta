import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { InfoTip } from '../../../../shared/ui/info-tip/info-tip';

@Component({
  selector: 'app-settings-section',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [InfoTip],
  template: `
    <section class="settings-group">
      <header class="group-header">
        <div class="group-title-row">
          <span class="group-icon" aria-hidden="true">
            <ng-content select="[section-icon]" />
          </span>
          <h2>{{ title() }}</h2>
          @if (tip()) {
            <app-info-tip [text]="tip()" [ariaLabel]="'About ' + title()" />
          }
        </div>
        <div class="group-action">
          <ng-content select="[section-action]" />
        </div>
      </header>

      <div class="group-surface" [class.is-flush]="flush()" [class.is-plain]="plain()">
        <ng-content />
      </div>
    </section>
  `,
  styles: `
    :host {
      display: block;
    }

    .settings-group {
      display: grid;
      gap: 0.7rem;
    }

    .group-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding-inline: 0.35rem;
    }

    .group-title-row {
      display: inline-flex;
      align-items: center;
      gap: 0.52rem;
      min-width: 0;
    }

    .group-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      line-height: 0;
      color: var(--cat-accent, rgba(255, 255, 255, 0.85));

      &:empty {
        display: none;
      }

      ::ng-deep svg {
        display: block;
      }
    }

    h2 {
      margin: 0;
      color: rgba(255, 255, 255, 0.9);
      font-size: 0.86rem;
      font-weight: 650;
      line-height: 1;
      letter-spacing: 0.045em;
      text-transform: uppercase;
    }

    .group-action:empty {
      display: none;
    }

    .group-surface {
      position: relative;
      isolation: isolate;
      display: grid;
      gap: 0.95rem;
      padding: 1.15rem 1.25rem;
      border: 0;
      border-radius: 1.25rem;
      overflow: clip;
      transform: translateZ(0);
      background: rgba(24, 29, 38, 0.54);
      backdrop-filter: var(--glass-blur-override, blur(18px) saturate(155%));
      -webkit-backdrop-filter: var(--glass-blur-override, blur(18px) saturate(155%));
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.16),
        inset 0 -1px 0 rgba(255, 255, 255, 0.04),
        0 14px 36px rgba(0, 0, 0, 0.22);

      &.is-flush {
        gap: 0;
        padding: 0;
      }

      &.is-plain {
        isolation: auto;
        overflow: visible;
        transform: none;
        padding: 0;
        background: transparent;
        backdrop-filter: none;
        -webkit-backdrop-filter: none;
        box-shadow: none;
      }
    }

    :host-context([data-reduced-glass='true']) .group-surface:not(.is-plain) {
      background: rgba(20, 25, 34, 0.9);
    }

    @media (max-width: 640px) {
      .group-surface:not(.is-flush):not(.is-plain) {
        padding: 1rem;
        border-radius: 1.1rem;
      }
    }
  `,
})
export class SettingsSection {
  readonly title = input.required<string>();
  readonly tip = input('');
  readonly flush = input(false);
  readonly plain = input(false);
}