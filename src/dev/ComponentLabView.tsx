/**
 * ComponentLabView：开发态真实组件 Playground（`/dev` 路由或顶栏 Lab 入口）。
 *
 * 严格约束：
 * - 100% 导入项目中真实业务组件（`InputFilter`、`SegmentedControl`、`SyncPreviewModal`、`SyncWorkspaceView`），禁止复制假实现；
 * - 支持切换 `normal` / `empty` / `loading` / `error` / `narrow (520px)` 容器状态；
 * - 实时输出回调事件日志供联调验证。
 */
import React, { useState } from 'react';
import { InputFilter } from '@/components/common/InputFilter';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { SyncPreviewModal } from '@/components/sync/SyncPreviewModal';
import { SyncWorkspaceView } from '@/components/sync/SyncWorkspaceView';
import { MOCK_DEVICE, MOCK_LIBRARY, MOCK_SYNC_ACTIONS } from '@/mocks/labFixtures';
import type { SyncFilterMode } from '@/prefs/storage';

type LabScenario = 'normal' | 'empty' | 'loading' | 'error' | 'narrow';

export const ComponentLabView: React.FC = () => {
  const [scenario, setScenario] = useState<LabScenario>('normal');
  const [filterDemo, setFilterDemo] = useState('');
  const [segDemo, setSegDemo] = useState<SyncFilterMode>('all');
  const [modalOpen, setModalOpen] = useState(false);
  const [queued, setQueued] = useState<Set<string>>(
    new Set(MOCK_SYNC_ACTIONS.map((a) => `${a.action}:${a.path}`))
  );
  const [logs, setLogs] = useState<string[]>(['[Lab] 已挂载真实组件实例']);

  const pushLog = (msg: string) => {
    setLogs((prev) => [`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`, ...prev.slice(0, 29)]);
  };

  return (
    <div className="sa-body">
      <aside className="sa-pane-left" style={{ width: 230 }}>
        <div className="sa-tree-head">
          <span>Component Lab (/dev)</span>
        </div>
        <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="sa-form-group">
            <span className="sa-form-label">状态场景切换</span>
            {(['normal', 'empty', 'loading', 'error', 'narrow'] as LabScenario[]).map((sc) => (
              <button
                key={sc}
                type="button"
                className={`sa-tree-item${scenario === sc ? ' active' : ''}`}
                onClick={() => {
                  setScenario(sc);
                  pushLog(`切换场景 -> ${sc}`);
                }}
              >
                <span>
                  {sc === 'normal' && '常规数据态 (Normal)'}
                  {sc === 'empty' && '真空白态 (Empty)'}
                  {sc === 'loading' && '加载骨架态 (Loading)'}
                  {sc === 'error' && '错误重试态 (Error)'}
                  {sc === 'narrow' && '窄容器压测 (540px)'}
                </span>
              </button>
            ))}
          </div>

          <div className="sa-form-group">
            <span className="sa-form-label">原子控件实验</span>
            <InputFilter
              value={filterDemo}
              onChange={(v) => {
                setFilterDemo(v);
                pushLog(`InputFilter onChange("${v}")`);
              }}
              matchCount={3}
              totalCount={12}
              placeholder="按 Esc 测试清空…"
            />
            <button
              type="button"
              className="sa-btn sa-btn-primary"
              onClick={() => setModalOpen(true)}
            >
              打开 SyncPreviewModal
            </button>
          </div>

          <div className="sa-form-group">
            <span className="sa-form-label">回调事件日志</span>
            <div
              className="swim-mono"
              style={{
                height: 220,
                overflowY: 'auto',
                background: 'var(--sa-surface-subtle)',
                border: '1px solid var(--sa-border)',
                borderRadius: 6,
                padding: 6,
                fontSize: 11,
              }}
            >
              {logs.map((l, i) => (
                <div key={i} style={{ marginBottom: 3 }}>
                  {l}
                </div>
              ))}
            </div>
          </div>
        </div>
      </aside>

      <main
        className="sa-pane-main"
        style={
          scenario === 'narrow'
            ? { maxWidth: 540, borderRight: '2px dashed var(--sa-accent)' }
            : undefined
        }
      >
        <div className="sa-toolbar">
          <span className="sa-toolbar-title">真实 SyncWorkspaceView 实例预览</span>
          <SegmentedControl
            ariaLabel="Lab 视图切换示例"
            value={segDemo}
            onChange={(v) => {
              setSegDemo(v);
              pushLog(`SegmentedControl -> ${v}`);
            }}
            options={[
              { value: 'all', label: '全部' },
              { value: 'local_only', label: '待同步' },
              { value: 'synced', label: '已同步' },
            ]}
          />
        </div>

        <SyncWorkspaceView
          library={scenario === 'empty' || scenario === 'loading' ? null : MOCK_LIBRARY}
          device={scenario === 'empty' || scenario === 'loading' ? null : MOCK_DEVICE}
          loading={scenario === 'loading'}
          error={scenario === 'error' ? '模拟 USB I/O 超时：/Volumes/WALKMAN 未响应' : null}
          filterMode={segDemo}
          onFilterModeChange={setSegDemo}
          catalogSide="local"
          onCatalogSideChange={(side) => pushLog(`切换目录页签 -> ${side}`)}
          sidebarWidth={180}
          onSidebarWidthChange={(w) => pushLog(`拖拽侧栏宽度 -> ${w}px`)}
          inspectorOpen={scenario !== 'narrow'}
          queuedKeys={queued}
          onToggleAction={(act) => {
            const k = `${act.action}:${act.path}`;
            setQueued((prev) => {
              const next = new Set(prev);
              if (next.has(k)) next.delete(k);
              else next.add(k);
              return next;
            });
            pushLog(`onToggleAction(${k})`);
          }}
          onBatchQueueActions={(items) => pushLog(`onBatchQueueActions(${items.length} 项)`)}
          onOpenSyncPreview={() => setModalOpen(true)}
          onPlayTrack={(area, path) => pushLog(`onPlayTrack(${area}, ${path})`)}
          onSendToSplitter={(p) => pushLog(`onSendToSplitter(${p})`)}
          onAddToPlaylistDraft={(p) => pushLog(`onAddToPlaylistDraft(${p})`)}
          onChangeLibraryRoot={() => pushLog('onChangeLibraryRoot()')}
          onRefresh={() => pushLog('onRefresh()')}
        />
      </main>

      <SyncPreviewModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        device={MOCK_DEVICE.target}
        actions={MOCK_SYNC_ACTIONS}
        liveProgress={null}
        onClearSucceeded={(ok) => pushLog(`onClearSucceeded(${ok.size} 项)`)}
        onExecute={async (selected) => {
          pushLog(`模拟执行 ${selected.length} 项（演示 1 条失败保留）`);
          return selected.map((item, idx) => ({
            action: item.action,
            path: item.path,
            success: idx !== 1,
            error: idx === 1 ? '模拟目标文件只读锁冲突' : '',
          }));
        }}
      />
    </div>
  );
};
