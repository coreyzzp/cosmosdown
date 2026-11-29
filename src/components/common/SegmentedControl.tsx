/**
 * SegmentedControl：互斥视图切换分段控件（非写操作按钮）。
 *
 * 行为路径：
 * - 点击任意分段触发 `onChange(option.value)`；
 * - 激活项通过 `aria-pressed="true"` 与轻描边高亮表达。
 *
 * 副作用：无。
 * Lab：`/dev` → SegmentedControl
 */
import React from 'react';
import type { ControllableValueProps } from '@/types/uiProps';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  count?: number;
}

export interface SegmentedControlProps<T extends string> extends ControllableValueProps<T> {
  /** 分段配置项列表 */
  options: Array<SegmentedOption<T>>;
  /** 控件组 aria-label */
  ariaLabel: string;
}

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
}: SegmentedControlProps<T>): React.ReactElement {
  return (
    <div className="sa-segmented" role="group" aria-label={ariaLabel}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            className="sa-seg-item"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
            {typeof opt.count === 'number' ? (
              <span className="swim-num" style={{ marginLeft: 4, opacity: 0.78 }}>
                ({opt.count})
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
