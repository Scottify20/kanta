import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import { LucideCheck, LucideChevronDown } from '@lucide/angular';

import { PopupPanel } from '../popup-panel/popup-panel';

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
}

let nextId = 0;

@Component({
  selector: 'app-select',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PopupPanel, LucideCheck, LucideChevronDown],
  templateUrl: './select.html',
  styleUrl: './select.scss',
})
export class Select {
  readonly options = input.required<SelectOption[]>();
  readonly value = model('');
  readonly label = input('Select');
  readonly placeholder = input('Select…');
  readonly disabled = input(false);
  readonly popupId = `select-${nextId++}`;

  readonly selectedLabel = computed(
    () => this.options().find((option) => option.value === this.value())?.label ?? this.placeholder(),
  );

  choose(option: SelectOption): void {
    if (option.disabled || this.disabled()) return;
    this.value.set(option.value);
  }
}