/**
 * InputFilter：标准列表关键字过滤框（可复用基础模式）。
 *
 * 行为路径：
 * - 受控输入即时触发 `onChange`，不等待回车；
 * - 输入框拥有焦点时按 `Escape` 清空输入并 `stopPropagation()`，避免误关外层浮层；
 * - 有过滤内容时显示清除按钮（`aria-label="清除过滤"`）；
 * - 传入 `matchCount` 与 `totalCount` 时以等宽数字显示 `matchCount/totalCount`。
 *
 * 副作用：无全局监听、无 RPC。
 * Lab：`/dev` → InputFilter
 */
import React from 'react';
import type { ControllableValueProps } from '@/types/uiProps';

export interface InputFilterProps extends ControllableValueProps<string> {
  /** 占位提示文案 */
  placeholder?: string;
  /** 当前匹配命中条数（可选） */
  matchCount?: number;
  /** 过滤前总条数（可选） */
  totalCount?: number;
  /** 是否使用紧凑高度（26px，用于左侧树或页签栏） */
  compact?: boolean;
  /** 无障碍标签 */
  ariaLabel?: string;
}

export const InputFilter: React.FC<InputFilterProps> = ({
  value,
  onChange,
  placeholder = '输入关键字过滤…',
  matchCount,
  totalCount,
  compact = false,
  ariaLabel,
}) => {
  const showCount =
    typeof matchCount === 'number' &&
    typeof totalCount === 'number' &&
    (value.trim().length > 0 || matchCount !== totalCount);

  return (
    <label className={`sa-filter${compact ? ' compact' : ''}`}>
      <span className="sa-filter-icon" aria-hidden="true">
        ⌕
      </span>
      <input
        type="text"
        className="sa-filter-input"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel || placeholder}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            e.stopPropagation();
            onChange('');
          }
        }}
      />
      {showCount && (
        <span className="sa-filter-count">
          {matchCount}/{totalCount}
        </span>
      )}
      {value && (
        <button
          type="button"
          className="sa-filter-clear"
          aria-label="清除过滤"
          title="清除过滤 (Esc)"
          onClick={() => onChange('')}
        >
          ×
        </button>
      )}
    </label>
  );
};
