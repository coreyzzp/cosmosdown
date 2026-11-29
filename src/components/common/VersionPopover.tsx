/**
 * VersionPopover：顶栏常驻版本号与最近变更摘要面板。
 *
 * 行为路径：
 * - 常驻显示 `v0.1.x`（数据只取 `currentWebUIVersion()`）；
 * - 支持鼠标 hover 预览、键盘 Tab `focus-visible` 展开、点击固定（三通道可达）；
 * - 固定或展开态下按 `Escape` 仅关闭本浮层并交还焦点给触发按钮；
 * - 列表展示最近 12 条版本记录，首句常驻，点击条目展开完整动机、可见行为与验证边界。
 *
 * 副作用：打开期间监听 `document` keydown (Escape) 与 pointerdown（点击外部关闭）。
 * Lab：`/dev` → VersionPopover
 */
import React, { useEffect, useId, useRef, useState } from 'react';
import { currentWebUIVersion, WEB_UI_VERSIONS } from '@/version';

export const VersionPopover: React.FC = () => {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [expandedVer, setExpandedVer] = useState<string | null>(WEB_UI_VERSIONS[0]?.ver ?? null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const descId = useId();

  const open = pinned || hovered;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPinned(false);
        setHovered(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panelRef.current?.contains(t) && !triggerRef.current?.contains(t)) {
        setPinned(false);
        setHovered(false);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  const recent = WEB_UI_VERSIONS.slice(0, 12);

  return (
    <div
      style={{ position: 'relative', display: 'inline-flex' }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        ref={triggerRef}
        type="button"
        className="sa-version-trigger"
        aria-expanded={open}
        aria-describedby={open ? descId : undefined}
        onFocus={() => setHovered(true)}
        onBlur={(e) => {
          if (!panelRef.current?.contains(e.relatedTarget as Node)) {
            setHovered(false);
          }
        }}
        onClick={() => setPinned((p) => !p)}
        title="查看版本与最近变更记录（点击固定）"
      >
        v{currentWebUIVersion()}
      </button>

      {open && (
        <div ref={panelRef} id={descId} role="dialog" aria-label="版本变更记录" className="sa-popover">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 8,
              paddingBottom: 6,
              borderBottom: '1px solid var(--sa-border)',
            }}
          >
            <strong style={{ fontSize: 12 }}>版本变更记录（最近 {recent.length} 条）</strong>
            <span style={{ fontSize: 11, color: 'var(--sa-text-3)' }}>
              {pinned ? '已固定 · Esc 关闭' : '点击版本号可固定'}
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {recent.map((item) => {
              const firstSentence = item.desc.split('。')[0] ?? item.desc;
              const isExpanded = expandedVer === item.ver;
              return (
                <div
                  key={item.ver}
                  style={{
                    padding: '6px 8px',
                    borderRadius: 6,
                    background: isExpanded ? 'var(--sa-surface-subtle)' : 'transparent',
                    border: '1px solid var(--sa-border)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setExpandedVer(isExpanded ? null : item.ver)}
                    style={{
                      width: '100%',
                      border: 0,
                      padding: 0,
                      background: 'transparent',
                      textAlign: 'left',
                      cursor: 'pointer',
                      fontFamily: 'var(--sa-font)',
                      display: 'flex',
                      alignItems: 'baseline',
                      gap: 8,
                    }}
                  >
                    <span className="swim-mono" style={{ color: 'var(--sa-accent)', fontWeight: 600 }}>
                      v{item.ver}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--sa-text)', fontWeight: 500, flex: 1 }}>
                      {firstSentence}
                    </span>
                  </button>
                  {isExpanded && (
                    <p
                      style={{
                        margin: '6px 0 0',
                        fontSize: 11.5,
                        lineHeight: 1.6,
                        color: 'var(--sa-text-2)',
                      }}
                    >
                      {item.desc}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
