/**
 * SyncPreviewModal：设备写操作预演与逐条执行反馈弹窗（批量模式：先预览、再执行、逐条反馈）。
 *
 * 行为路径：
 * - 展示本次将写入目标设备（真机 `/Volumes/WALKMAN` 或虚拟沙盒）的每一条动作（拷贝音频、覆盖、删除设备上的单个文件或文件夹、写入播放列表、清理 `._*` 垃圾文件）；
 * - 左右两边只是拷贝关系：删除只作用于设备副本，不回写、不比对本地目录；
 * - 明确计算变更后的闪存占用与 Sony 90% 安全水位预警；超出总容量时阻断执行并说明原因；
 * - 用户可逐条取消勾选或全选/全不选；
 * - 执行中锁定更改。按钮内显示真实进度：有写入字节时按已写入字节，否则按已完成项数；未知总量不显示百分比；
 * - 若存在部分失败，逐条保留失败对象与具体错误，绝不用统一成功掩盖。
 *
 * 副作用：调用 `swimClient.executeSync`。
 * Lab：`/dev` → SyncPreviewModal
 */
import React, { useEffect, useMemo, useState } from 'react';
import type { DeviceTarget, ProgressEvent, SyncActionItem, SyncItemOutcome } from '@/gen/swim_sync';
import type { OpenableOverlayProps } from '@/types/uiProps';
import { evaluateSyncBudget, formatWritePercent, writeProgressRatio } from '@/utils/syncModel';
import { formatFileSize } from '@/format';

export interface SyncPreviewModalProps extends OpenableOverlayProps {
  /** 当前目标设备信息 */
  device: DeviceTarget | null;
  /** 候选同步动作清单 */
  actions: SyncActionItem[];
  /** 执行同步回调 */
  onExecute: (selected: SyncActionItem[]) => Promise<SyncItemOutcome[]>;
  /** 清除已完成项回调 */
  onClearSucceeded: (succeededKeys: Set<string>) => void;
  /** 实时任务进度 */
  liveProgress: ProgressEvent | null;
}

const ACTION_LABELS: Record<string, { label: string; cls: string }> = {
  copy_music: { label: '拷贝到设备', cls: 'sa-tag-blue' },
  replace_music: { label: '覆盖更新', cls: 'sa-tag-amber' },
  remove_music: { label: '删除设备文件', cls: 'sa-tag-red' },
  remove_device_folder: { label: '删除设备文件夹', cls: 'sa-tag-red' },
  remove_playlist: { label: '删除设备列表', cls: 'sa-tag-red' },
  sync_playlist: { label: '写入播放列表', cls: 'sa-tag-green' },
  clean_junk: { label: '清理残留 ._*', cls: 'sa-tag-neutral' },
};

const STAGE_LABEL: Record<string, string> = {
  copy_music: '正在拷贝',
  replace_music: '正在覆盖',
  remove_music: '正在删除文件',
  remove_device_folder: '正在删除文件夹',
  remove_playlist: '正在删除列表',
  sync_playlist: '正在写入列表',
  clean_junk: '正在清理残留',
  done: '写入完成',
};

export function actionKey(item: SyncActionItem): string {
  return `${item.action}:${item.path}`;
}

export const SyncPreviewModal: React.FC<SyncPreviewModalProps> = ({
  open,
  onClose,
  device,
  actions,
  onExecute,
  onClearSucceeded,
  liveProgress,
}) => {
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(new Set());
  const [running, setRunning] = useState(false);
  const [outcomes, setOutcomes] = useState<SyncItemOutcome[] | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setCheckedKeys(new Set(actions.map(actionKey)));
      setOutcomes(null);
      setFatalError(null);
      setRunning(false);
    }
  }, [open, actions]);

  const selectedActions = useMemo(
    () => actions.filter((a) => checkedKeys.has(actionKey(a))),
    [actions, checkedKeys]
  );

  const budget = useMemo(
    () =>
      evaluateSyncBudget(
        selectedActions,
        device?.totalBytes ?? 0,
        device?.usedBytes ?? 0,
        device?.maxFullPercent ?? 90
      ),
    [selectedActions, device]
  );

  if (!open) return null;

  const isRealDevice = device?.kind === 'real';
  const failedOutcomes = outcomes?.filter((o) => !o.success) ?? [];
  const succeededCount = outcomes?.filter((o) => o.success).length ?? 0;
  const writeProgress =
    running && liveProgress?.eventType === 'sync'
      ? {
          current: liveProgress.current,
          total: liveProgress.total,
          bytesDone: liveProgress.bytesDone,
          bytesTotal: liveProgress.bytesTotal,
          stage: liveProgress.stage,
        }
      : null;
  const progressRatio = writeProgressRatio(writeProgress);
  const progressLabel = (() => {
    if (!running) return null;
    const stage = STAGE_LABEL[liveProgress?.stage ?? ''] ?? '正在写入';
    const count =
      liveProgress && liveProgress.total > 0
        ? `${liveProgress.current}/${liveProgress.total}`
        : `${selectedActions.length} 项`;
    const percent = progressRatio == null ? '' : `${formatWritePercent(progressRatio)} `;
    const name = liveProgress?.title ? ` · ${liveProgress.title}` : '';
    return `${percent}${stage} ${count}${name}`;
  })();

  const handleRun = async () => {
    if (running || selectedActions.length === 0 || budget.exceedsCapacity) return;
    setRunning(true);
    setFatalError(null);
    try {
      const res = await onExecute(selectedActions);
      setOutcomes(res);
      const okSet = new Set(res.filter((r) => r.success).map((r) => `${r.action}:${r.path}`));
      onClearSucceeded(okSet);
    } catch (err) {
      setFatalError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div
      className="swim-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) onClose();
      }}
    >
      <div
        className="sa-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="确认设备同步变更"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !running) {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="sa-dialog-head">
          <div>
            <h2>确认设备同步计划</h2>
            <div style={{ fontSize: 12, color: 'var(--sa-text-3)', marginTop: 2 }}>
              目标：{device ? `${device.name} (${device.rootPath})` : '未选择设备'} ·{' '}
              {isRealDevice ? '真实 USB 设备（逐文件原子写入，不碰本地原件）' : '本地虚拟沙盒'}
            </div>
          </div>
          <button
            type="button"
            className="sa-icon-btn"
            disabled={running}
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            ✕
          </button>
        </div>

        <div className="sa-dialog-body">
          {/* 容量测算与风险提示（当场可见，不藏进 hover） */}
          {device && device.totalBytes > 0 && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 6,
                border: '1px solid var(--sa-border)',
                background: 'var(--sa-surface-subtle)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontSize: 12, fontWeight: 600 }}>
                  预计同步后占用：{formatFileSize(budget.projectedUsedBytes)} /{' '}
                  {formatFileSize(device.totalBytes)}（{budget.projectedPercent}%）
                </div>
                <div style={{ fontSize: 11, color: 'var(--sa-text-3)' }}>
                  本次净变化：{budget.netDeltaBytes >= 0 ? '+' : '-'}
                  {formatFileSize(Math.abs(budget.netDeltaBytes))} · 当前剩余{' '}
                  {formatFileSize(device.freeBytes)}
                </div>
              </div>
              {budget.exceedsCapacity ? (
                <span className="sa-tag sa-tag-red">超出设备总容量，请先取消部分大文件或切分音频</span>
              ) : budget.exceedsSafeWatermark ? (
                <span className="sa-tag sa-tag-amber">
                  超过 Sony 建议上限 ({device.maxFullPercent}%)，建议清理旧播客
                </span>
              ) : (
                <span className="sa-tag sa-tag-green">容量充足</span>
              )}
            </div>
          )}

          {isRealDevice && selectedActions.some((a) => a.action.startsWith('remove_')) && (
            <div className="sa-alert sa-alert-warn" style={{ margin: 0 }}>
              <span>
                风险确认：包含 {budget.removeCount} 项从真机永久删除操作；仅删除 Walkman 上的副本，本地工作区文件保留不变。
              </span>
            </div>
          )}

          {running && (
            <div className="sa-alert sa-alert-info" style={{ margin: 0 }} role="status">
              <span>
                {liveProgress?.title
                  ? `正在写入第 ${liveProgress.current}/${liveProgress.total} 项，请勿拔出设备。`
                  : '正在连接设备并准备写入，请勿拔出设备。'}
              </span>
            </div>
          )}

          {fatalError && (
            <div className="sa-alert sa-alert-error" style={{ margin: 0 }} role="alert">
              <span>执行中断：{fatalError}</span>
            </div>
          )}

          {outcomes && (
            <div
              className={`sa-alert ${failedOutcomes.length > 0 ? 'sa-alert-warn' : 'sa-alert-info'}`}
              style={{ margin: 0, flexDirection: 'column', alignItems: 'flex-start' }}
              role="status"
            >
              <strong>
                执行结果：成功 {succeededCount} 项，失败 {failedOutcomes.length} 项
              </strong>
              {failedOutcomes.map((f) => (
                <div key={`${f.action}:${f.path}`} style={{ fontSize: 11.5 }}>
                  ✕ {f.path} — {f.error}
                </div>
              ))}
            </div>
          )}

          {actions.length === 0 ? (
            <div className="sa-state-box">
              <h3>暂无待执行的同步操作</h3>
              <p>可在「曲库与同步」中勾选本地待同步音频、标记设备待移除文件，或一键清理 macOS ._* 残留文件。</p>
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 12, color: 'var(--sa-text-2)' }}>
                  已选 <strong className="swim-num">{selectedActions.length}</strong> /{' '}
                  <span className="swim-num">{actions.length}</span> 项
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="sa-btn sa-btn-sm"
                    disabled={running}
                    onClick={() => setCheckedKeys(new Set(actions.map(actionKey)))}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="sa-btn sa-btn-sm"
                    disabled={running}
                    onClick={() => setCheckedKeys(new Set())}
                  >
                    全不选
                  </button>
                </div>
              </div>

              <div
                style={{
                  border: '1px solid var(--sa-border)',
                  borderRadius: 6,
                  maxHeight: 280,
                  overflowY: 'auto',
                }}
              >
                {actions.map((item) => {
                  const k = actionKey(item);
                  const checked = checkedKeys.has(k);
                  const meta = ACTION_LABELS[item.action] ?? {
                    label: item.action,
                    cls: 'sa-tag-neutral',
                  };
                  return (
                    <label
                      key={k}
                      className="sa-row"
                      style={{ gridTemplateColumns: '22px 112px minmax(0, 1fr) 84px' }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={running}
                        onChange={(e) => {
                          const next = new Set(checkedKeys);
                          if (e.target.checked) next.add(k);
                          else next.delete(k);
                          setCheckedKeys(next);
                        }}
                      />
                      <span className={`sa-tag ${meta.cls}`}>{meta.label}</span>
                      <span className="sa-cell-ellipsis" title={item.path}>
                        {item.path}
                      </span>
                      <span
                        className="swim-num"
                        style={{ textAlign: 'right', fontSize: 11, color: 'var(--sa-text-3)' }}
                      >
                        {item.sizeDeltaBytes === 0
                          ? '—'
                          : `${item.sizeDeltaBytes > 0 ? '+' : '-'}${formatFileSize(
                              Math.abs(item.sizeDeltaBytes)
                            )}`}
                      </span>
                    </label>
                  );
                })}
              </div>
            </>
          )}
        </div>

        <div className="sa-dialog-foot">
          <span style={{ fontSize: 11, color: 'var(--sa-text-3)' }}>
            同步完成后在 macOS Finder 点击推出图标再拔下 Walkman。
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="sa-btn" disabled={running} onClick={onClose}>
              {outcomes && failedOutcomes.length === 0 ? '完成并关闭' : '取消'}
            </button>
            {actions.length > 0 && (
              <button
                type="button"
                className={`sa-btn sa-btn-primary${running ? ' sa-btn-progress' : ''}`}
                disabled={
                  running ||
                  selectedActions.length === 0 ||
                  !device?.connected ||
                  budget.exceedsCapacity
                }
                aria-busy={running}
                aria-valuemin={running && progressRatio != null ? 0 : undefined}
                aria-valuemax={running && progressRatio != null ? 100 : undefined}
                aria-valuenow={
                  running && progressRatio != null ? Math.round(progressRatio * 1000) / 10 : undefined
                }
                title={
                  running
                    ? progressLabel ?? '正在写入'
                    : !device?.connected
                      ? '当前设备未连接'
                      : budget.exceedsCapacity
                        ? '超出设备剩余容量'
                        : undefined
                }
                onClick={() => void handleRun()}
              >
                {running && (
                  <span
                    className={`sa-btn-progress-fill${progressRatio == null ? ' indeterminate' : ''}`}
                    style={progressRatio == null ? undefined : { width: `${progressRatio * 100}%` }}
                  />
                )}
                <span className="sa-btn-progress-label">
                  {running
                    ? progressLabel
                    : isRealDevice
                      ? `写入真机 (${selectedActions.length} 项)`
                      : `写入沙盒 (${selectedActions.length} 项)`}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
