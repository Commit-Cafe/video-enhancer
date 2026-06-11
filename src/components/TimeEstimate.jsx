import React from 'react';
import { formatTimeEstimate } from '../utils/format';

export default function TimeEstimate({ estimate }) {
  if (!estimate) return null;

  const totalPercent = 100;
  const phases = [
    { label: '解码', seconds: estimate.breakdown?.decode || 0, color: '#3b82f6' },
    { label: '画质超分', seconds: estimate.breakdown?.upscale || 0, color: '#8b5cf6' },
    { label: '帧率插值', seconds: estimate.breakdown?.interpolate || 0, color: '#06b6d4' },
    { label: '字幕生成', seconds: estimate.breakdown?.subtitle || 0, color: '#ec4899' },
    { label: '编码', seconds: estimate.breakdown?.encode || 0, color: '#10b981' },
    { label: '音频合成', seconds: estimate.breakdown?.mux || 0, color: '#f59e0b' },
  ].filter((p) => p.seconds > 0);

  const maxSeconds = Math.max(...phases.map((p) => p.seconds), 1);

  return (
    <div className="time-estimate">
      <h3 className="settings-title">预估处理时长</h3>

      <div className="estimate-total">
        <span className="estimate-total-label">
          共 {estimate.taskCount} 个视频，预估总时长
        </span>
        <span className="estimate-total-value">
          {formatTimeEstimate(estimate.totalSeconds)}
        </span>
      </div>

      <div className="estimate-breakdown">
        {phases.map((phase) => (
          <div key={phase.label} className="estimate-phase">
            <span className="phase-label">{phase.label}</span>
            <div className="phase-bar-bg">
              <div
                className="phase-bar"
                style={{
                  width: `${(phase.seconds / maxSeconds) * totalPercent}%`,
                  backgroundColor: phase.color,
                }}
              />
            </div>
            <span className="phase-time">{formatTimeEstimate(phase.seconds)}</span>
          </div>
        ))}
      </div>

    </div>
  );
}
