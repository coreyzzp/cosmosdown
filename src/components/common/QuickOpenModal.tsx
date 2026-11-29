/**
 * QuickOpenModal：键盘驱动的全局快速打开与命令面板（Ctrl/Cmd + O）。
 *
 * 行为路径：
 * - 直接输入关键字实时过滤（前缀优先于子串，加粗高亮暂以标签清晰区分）；
 * - `Tab` / `Shift + Tab` 循环切换范围（全部 / 本地音频 / 设备音频 / 播放列表 / 命令）；
 * - `@` 前缀限定播放列表，`#` 前缀限定工作台切换命令；
 * - `↑` / `↓` 移动高亮，`Enter` 在当前窗格打开/执行，`Ctrl/Cmd + Enter` 直接送入切分器或试听；
 * - `Escape` 关闭并恢复触发前焦点。
 *
 * 副作用：打开期间自动聚焦搜索框，拦截面板内方向键/Tab/Escape。
 * Lab：`/dev` → QuickOpenModal
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { OpenableOverlayProps } from '@/types/uiProps';
import { formatFileSize } from '@/format';

export type QuickScope = 'all' | 'local' | 'device' | 'playlists' | 'commands';

export interface QuickCandidate {
  id: string;
  scope: Exclude<QuickScope, 'all'>;
  title: string;
  subtitle: string;
  sizeBytes?: number;
  badge?: string;
  onSelect: (altMode: boolean) => void;
}

export interface QuickOpenModalProps extends OpenableOverlayProps {
  /** 全部可检索候选项 */
  candidates: QuickCandidate[];
  /** 初始停留范围 */
  initialScope?: QuickScope;
  /** 范围变更记忆回调 */
  onScopeChange?: (scope: QuickScope) => void;
}

const SCOPES: Array<{ key: QuickScope; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'local', label: '本地 MP3' },
  { key: 'device', label: '设备音频' },
  { key: 'playlists', label: '播放列表 (@)' },
  { key: 'commands', label: '命令 (#)' },
];

export const QuickOpenModal: React.FC<QuickOpenModalProps> = ({
  open,
  onClose,
  candidates,
  initialScope = 'all',
  onScopeChange,
}) => {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<QuickScope>(initialScope);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const effectiveScope: QuickScope = query.startsWith('@')
    ? 'playlists'
    : query.startsWith('#')
      ? 'commands'
      : scope;

  const cleanTerm = query.replace(/^[@#]/, '').trim().toLowerCase();

  const matches = useMemo(() => {
    const pool =
      effectiveScope === 'all'
        ? candidates
        : candidates.filter((c) => c.scope === effectiveScope);

    if (!cleanTerm) return pool.slice(0, 40);

    const scored = pool
      .map((item) => {
        const t = item.title.toLowerCase();
        const sub = item.subtitle.toLowerCase();
        if (t.startsWith(cleanTerm)) return { item, score: 3 };
        if (t.includes(cleanTerm)) return { item, score: 2 };
        if (sub.includes(cleanTerm)) return { item, score: 1 };
        return null;
      })
      .filter((x): x is { item: QuickCandidate; score: number } => x !== null)
      .sort((a, b) => b.score - a.score);

    return scored.slice(0, 40).map((s) => s.item);
  }, [candidates, effectiveScope, cleanTerm]);

  useEffect(() => {
    setActiveIndex(0);
  }, [cleanTerm, effectiveScope]);

  if (!open) return null;

  const cycleScope = (dir: 1 | -1) => {
    const idx = SCOPES.findIndex((s) => s.key === scope);
    const next = SCOPES[(idx + dir + SCOPES.length) % SCOPES.length].key;
    setScope(next);
    onScopeChange?.(next);
  };

  return (
    <div
      className="swim-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="sa-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="快速打开"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
            return;
          }
          if (e.key === 'Tab') {
            e.preventDefault();
            cycleScope(e.shiftKey ? -1 : 1);
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActiveIndex((i) => (matches.length ? (i + 1) % matches.length : 0));
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActiveIndex((i) => (matches.length ? (i - 1 + matches.length) % matches.length : 0));
            return;
          }
          if (e.key === 'Enter' && matches[activeIndex]) {
            e.preventDefault();
            const target = matches[activeIndex];
            onClose();
            target.onSelect(e.metaKey || e.ctrlKey);
          }
        }}
      >
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--sa-border)' }}>
          <input
            ref={inputRef}
            type="text"
            className="sa-input"
            style={{ width: '100%' }}
            placeholder="搜索曲目、播放列表 (@) 或命令 (#)…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div style={{ display: 'flex', gap: 4, marginTop: 8, flexWrap: 'wrap' }}>
            {SCOPES.map((s) => (
              <button
                key={s.key}
                type="button"
                className={`sa-btn sa-btn-sm${effectiveScope === s.key ? ' sa-btn-primary' : ''}`}
                onClick={() => {
                  setScope(s.key);
                  onScopeChange?.(s.key);
                  inputRef.current?.focus();
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ maxHeight: 360, overflowY: 'auto' }}>
          {matches.length === 0 ? (
            <div className="sa-state-box" style={{ padding: '28px 16px' }}>
              <p>没有匹配的条目，试试切换范围（Tab）或缩短关键词</p>
            </div>
          ) : (
            matches.map((item, idx) => (
              <div
                key={item.id}
                className={`sa-row${idx === activeIndex ? ' selected' : ''}`}
                style={{ gridTemplateColumns: 'minmax(0, 1fr) auto' }}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={(e) => {
                  onClose();
                  item.onSelect(e.metaKey || e.ctrlKey);
                }}
              >
                <div className="sa-cell-ellipsis">
                  <strong>{item.title}</strong>
                  <span className="sa-cell-sub">{item.subtitle}</span>
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {typeof item.sizeBytes === 'number' && item.sizeBytes > 0 && (
                    <span className="swim-num" style={{ fontSize: 11, color: 'var(--sa-text-3)' }}>
                      {formatFileSize(item.sizeBytes)}
                    </span>
                  )}
                  {item.badge && <span className="sa-tag sa-tag-neutral">{item.badge}</span>}
                </div>
              </div>
            ))
          )}
        </div>

        <div
          style={{
            padding: '6px 12px',
            borderTop: '1px solid var(--sa-border)',
            background: 'var(--sa-surface-subtle)',
            fontSize: 11,
            color: 'var(--sa-text-3)',
            display: 'flex',
            justifyContent: 'space-between',
          }}
        >
          <span>Tab 切换范围 · ↑↓ 选择 · Enter 打开 · Ctrl/Cmd+Enter 在切分器中打开</span>
          <span className="swim-num">显示 {matches.length} 条（上限 40）</span>
        </div>
      </div>
    </div>
  );
};
