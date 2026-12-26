import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { STATUS_LABELS, PHASE_LABELS } from '../utils/format';
import { formatTimeEstimate } from '../utils/format';
import { getElectronAPI } from '../lib/electron.js';

/**
 * Live elapsed-seconds ticker.
 *
 * The main process only pushes an `elapsed` value when it emits a progress
 * event (throttled to ~8/s, and not at all during phases like mux that have
 * no progress callback). Without a local clock the displayed timer would
 * freeze between pushes. This hook re-derives elapsed once per second from
 * the task's `startTime` epoch (also pushed by the main process) so the UI
 * keeps ticking smoothly.
 *
 * Ticks only while the task is actively processing. Paused / finished tasks
 * freeze at their last value — which matches the "resume restarts from 0"
 * semantics on the backend (a resumed task gets a fresh startTime).
 */
function useLiveElapsed(task) {
  const [tick, setTick] = useState(0);
  const timerRef = useRef(null);

  useEffect(() => {
    const active = task.status === 'processing' && task.startTime;
    if (!active) return undefined;
    timerRef.current = setInterval(() => setTick((n) => n + 1), 1000);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [task.status, task.startTime]);

  // Reference tick so the linter doesn't complain it's unused; the state
  // change itself is what triggers re-render with a fresh Date.now().
  void tick;

  if (task.status === 'processing' && task.startTime) {
    return Math.max(0, (Date.now() - task.startTime) / 1000);
  }
  return task.elapsed || 0;
}

const TABS = [
  { key: 'queued',      label: '待处理', icon: '⏳' },
  { key: 'processing',  label: '处理中', icon: '⚙️' },
  { key: 'complete',    label: '已成功', icon: '✓' },
  { key: 'error',       label: '有报错', icon: '✖' },
];

export default function TaskQueue({
  tasks,
  isProcessing,
  isPaused,
  batchResult,
  onCancelTask,
  onCancelAll,
  onPause,
  onResume,
}) {
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState('queued');
  const [pendingCancelAll, setPendingCancelAll] = useState(false);
  const [gpuStats, setGpuStats] = useState(null);

  // Poll GPU stats every 5s while a batch is running, so the user can spot
  // thermal / VRAM pressure at a glance. Stops when idle to avoid waking
  // nvidia-smi in the background.
  useEffect(() => {
    if (!isProcessing) {
      setGpuStats(null);
      return;
    }
    let active = true;
    const poll = async () => {
      try {
        const stats = await getElectronAPI().getGpuStats();
        if (active && stats && stats.nvidiaAvailable) setGpuStats(stats);
      } catch (_) { /* GPU query best-effort */ }
    };
    poll();
    const timer = setInterval(poll, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [isProcessing]);

  const toggleDrawer = useCallback(() => setExpanded((v) => !v), []);

  const handleCancelAll = async () => {
    if (pendingCancelAll) return;
    setPendingCancelAll(true);
    try {
      const confirmed = await getElectronAPI().confirmDialog({
        title: '取消所有任务',
        message: '确定要取消所有正在处理的任务吗？已完成的结果将保留，但未完成的进度将丢失。',
      });
      if (confirmed) onCancelAll();
    } finally {
      setPendingCancelAll(false);
    }
  };

  const handleCancelTask = async (taskId, fileName) => {
    const confirmed = await getElectronAPI().confirmDialog({
      title: '取消任务',
      message: `确定要取消任务「${fileName}」吗？当前进度将丢失。`,
    });
    if (confirmed) onCancelTask(taskId);
  };

  // Group tasks by tab
  const grouped = useMemo(() => {
    const map = { queued: [], processing: [], complete: [], error: [] };
    for (const t of tasks) {
      if (t.status === 'cancelled') continue;
      const key = t.status === 'paused' ? 'processing' : t.status;
      if (map[key]) map[key].push(t);
    }
    return map;
  }, [tasks]);

  const completedCount = tasks.filter(t => t.status === 'complete').length;
  const totalCount = tasks.length;
  const overallProgress = totalCount > 0 ? completedCount / totalCount : 0;

  const drawerClass = expanded ? 'drawer-expanded' : 'drawer-collapsed';

  return (
    <div className={`task-queue ${drawerClass}`} role="region" aria-label="任务队列">
      {/* Toggle bar - always visible */}
      <div className="task-queue-toggle" onClick={toggleDrawer} role="button" tabIndex={0}
        aria-expanded={expanded} aria-label={expanded ? '收起任务队列' : '展开任务队列'}>
        <div className="task-queue-toggle-handle" />
        <div className="task-queue-toggle-left">
          <span className="task-queue-toggle-icon">▶</span>
          <span className="task-queue-toggle-title">
            任务队列 {totalCount > 0 && `${completedCount}/${totalCount}`}
          </span>
        </div>
        <div className="task-queue-toggle-progress">
          {isProcessing && (
            <span className="spinner" />
          )}
          <span className="task-queue-toggle-pct">{Math.round(overallProgress * 100)}%</span>
        </div>
      </div>

      {/* Drawer body */}
      <div className="task-queue-body">
        {/* Header with actions */}
        <div className="task-queue-header">
          <div className="task-queue-title-row">
            <h3>任务队列 ({completedCount}/{totalCount} 完成)</h3>
            <div className="task-queue-actions">
              {isProcessing && !isPaused && (
                <button className="btn-pause-all" onClick={onPause} aria-label="暂停所有任务">
                  暂停
                </button>
              )}
              {isProcessing && isPaused && (
                <button className="btn-resume-all" onClick={onResume} aria-label="继续所有任务">
                  继续
                </button>
              )}
              {isProcessing && (
                <button className="btn-cancel-all" onClick={handleCancelAll} aria-label="取消所有任务">
                  全部取消
                </button>
              )}
            </div>
          </div>
          <div className="overall-progress" aria-live="polite" aria-atomic="true">
            <div className="progress-bar-bg">
              <div className="progress-bar-fill" style={{ width: `${overallProgress * 100}%` }} />
            </div>
            <span className="progress-text">{Math.round(overallProgress * 100)}%</span>
          </div>
          {isProcessing && gpuStats && (
            <div
              className={`task-queue-gpu-row ${
                gpuStats.temperature >= 90 || gpuStats.gpuUtilization >= 95 ? 'gpu-warn' : ''
              }`}
              title={`GPU 利用率 ${gpuStats.gpuUtilization}%`}
            >
              <span>🌡 {gpuStats.temperature}°C</span>
              <span>显存 {gpuStats.vramUsed}/{gpuStats.vramTotal}MB</span>
              <span>利用率 {gpuStats.gpuUtilization}%</span>
            </div>
          )}
        </div>

        {/* Tab bar */}
        <div className="task-tabs" role="tablist">
          {TABS.map((tab) => {
            const count = grouped[tab.key]?.length || 0;
            return (
              <button
                key={tab.key}
                role="tab"
                aria-selected={activeTab === tab.key}
                className={`task-tab ${activeTab === tab.key ? 'tab-active' : ''} tab-${tab.key}`}
                onClick={() => setActiveTab(tab.key)}
              >
                <span className="tab-icon">{tab.icon}</span>
                <span className="tab-label">{tab.label}</span>
                {count > 0 && <span className="tab-count">{count}</span>}
              </button>
            );
          })}
        </div>

        {/* Tab content */}
        <div className="task-tab-content" role="tabpanel">
          {grouped[activeTab]?.length > 0 ? (
            <div className="task-items">
              {grouped[activeTab].map((task) => (
                <TaskItem
                  key={task.id}
                  task={task}
                  onCancel={() => handleCancelTask(task.id, task.fileName)}
                  isProcessing={isProcessing}
                />
              ))}
            </div>
          ) : (
            <div className="task-empty">暂无{TABS.find(t => t.key === activeTab)?.label || ''}的任务</div>
          )}
        </div>

        {/* Batch result */}
        {batchResult && (
          <div className="batch-result" role="status" aria-live="polite">
            <div className="batch-result-summary">
              批量处理完成:
              <span className="result-ok"> {batchResult.completed} 成功</span>
              {batchResult.errors > 0 && (
                <span className="result-err"> {batchResult.errors} 失败</span>
              )}
              {batchResult.cancelled > 0 && (
                <span className="result-cancel"> {batchResult.cancelled} 取消</span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function TaskItem({ task, onCancel, isProcessing }) {
  const isCancellable = task.status === 'queued' || task.status === 'processing';
  const [copied, setCopied] = useState(false);
  // Live ticking elapsed for the active task; frozen final value otherwise.
  const elapsed = useLiveElapsed(task);

  const handleCopyError = async () => {
    try {
      await navigator.clipboard.writeText(task.error || '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (_) { /* clipboard may be unavailable in some contexts */ }
  };

  const isActive = task.status === 'processing' || task.status === 'paused';
  const isTerminal = task.status === 'complete' || task.status === 'error' || task.status === 'cancelled';

  return (
    <div className={`task-item task-${task.status}`}>
      <div className="task-item-header">
        <span className="task-item-name">{task.fileName}</span>
        <div className="task-item-header-right">
          <span className={`task-status status-${task.status}`} aria-live="polite">
            {STATUS_LABELS[task.status] || task.status}
          </span>
          {isCancellable && isProcessing && (
            <button className="btn-cancel-task" onClick={onCancel} aria-label={`取消任务 ${task.fileName}`}>
              取消
            </button>
          )}
        </div>
      </div>

      {isActive && (
        <div className="task-progress">
          <div className="task-phase-label">
            {PHASE_LABELS[task.phase] || task.phase}
          </div>
          <div className="progress-bar-bg">
            <div className="progress-bar-fill" style={{ width: `${task.progress * 100}%` }} />
          </div>
          <span className="progress-text">{Math.round(task.progress * 100)}%</span>
          {elapsed > 0 && (
            <span className="task-elapsed">已用时 {formatTimeEstimate(elapsed)}</span>
          )}
        </div>
      )}

      {/* Final duration for finished tasks — the active block above
          unmounts on completion, so without this the user would lose the
          timing info the moment a task ends. */}
      {isTerminal && elapsed > 0 && (
        <div className="task-final-time">总用时 {formatTimeEstimate(elapsed)}</div>
      )}

      {task.status === 'complete' && task.outputPath && (
        <div className="task-output">
          <span className="task-output-path" title={task.outputPath}>{task.outputPath}</span>
          <button
            className="btn-open-folder"
            onClick={() => getElectronAPI().showItemInFolder(task.outputPath)}
            aria-label="在文件夹中显示"
          >
            打开文件夹
          </button>
        </div>
      )}

      {task.status === 'error' && task.error && (
        <div className="task-error-detail">
          <span className="task-error-text">{task.error}</span>
          <button
            className="btn-copy-error"
            onClick={handleCopyError}
            aria-label="复制错误详情"
          >
            {copied ? '已复制' : '复制详情'}
          </button>
        </div>
      )}
    </div>
  );
}
