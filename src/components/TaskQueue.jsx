import React, { useState, useMemo, useCallback } from 'react';
import { STATUS_LABELS, PHASE_LABELS } from '../utils/format';
import { formatTimeEstimate } from '../utils/format';
import { getElectronAPI } from '../lib/electron.js';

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
  const errorCount = tasks.filter(t => t.status === 'error').length;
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
          <span className="task-queue-toggle-icon">▲</span>
          <span className="task-queue-toggle-title">
            任务队列 ({completedCount}/{totalCount} 完成)
          </span>
        </div>
        <div className="task-queue-toggle-progress">
          {isProcessing && (
            <span className="spinner" />
          )}
          <div className="task-queue-toggle-bar">
            <div className="task-queue-toggle-bar-fill"
              style={{ width: `${overallProgress * 100}%` }} />
          </div>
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

  return (
    <div className={`task-item task-${task.status}`}>
      <div className="task-item-header">
        <span className="task-item-name">{task.fileName}</span>
        <span className={`task-status status-${task.status}`} aria-live="polite">
          {STATUS_LABELS[task.status] || task.status}
        </span>
      </div>

      {(task.status === 'processing' || task.status === 'paused') && (
        <div className="task-progress">
          <div className="task-phase-label">
            {PHASE_LABELS[task.phase] || task.phase}
          </div>
          <div className="progress-bar-bg">
            <div className="progress-bar-fill" style={{ width: `${task.progress * 100}%` }} />
          </div>
          <span className="progress-text">{Math.round(task.progress * 100)}%</span>
          {task.elapsed > 0 && (
            <span className="task-elapsed">已用时 {formatTimeEstimate(task.elapsed)}</span>
          )}
        </div>
      )}

      {task.status === 'complete' && task.outputPath && (
        <div className="task-output">
          输出: {task.outputPath}
        </div>
      )}

      {task.status === 'error' && task.error && (
        <div className="task-error-detail">
          {task.error}
        </div>
      )}

      {isCancellable && isProcessing && (
        <button className="btn-cancel-task" onClick={onCancel} aria-label={`取消任务 ${task.fileName}`}>
          取消
        </button>
      )}
    </div>
  );
}
