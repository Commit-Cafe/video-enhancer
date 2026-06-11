import React, { useMemo } from 'react';
import { getQualityPresets, getFrameRatePresets } from '../utils/format';

export default function SettingsPanel({
  videos,
  qualityPreset,
  frameRatePreset,
  subtitleEnabled,
  onQualityChange,
  onFrameRateChange,
  onSubtitleChange,
  disabled,
}) {
  // Compute presets based on first valid video
  const referenceVideo = useMemo(
    () => videos.find((v) => v.isValid),
    [videos]
  );

  const qualityPresets = useMemo(
    () => (referenceVideo ? getQualityPresets(referenceVideo.width, referenceVideo.height) : []),
    [referenceVideo]
  );

  const frameRatePresets = useMemo(
    () => (referenceVideo ? getFrameRatePresets(referenceVideo.fps) : []),
    [referenceVideo]
  );

  const hasVideos = videos.some((v) => v.isValid);

  return (
    <div className="settings-panel">
      {/* Quality preset */}
      <div className="settings-section">
        <h3 className="settings-title">画质提升</h3>
        {!hasVideos ? (
          <p className="settings-hint">请先导入视频文件</p>
        ) : (
          <div className="preset-grid">
            {qualityPresets.map((preset) => (
              <button
                key={preset.id}
                className={`preset-card ${qualityPreset === preset.id ? 'selected' : ''}`}
                onClick={() => onQualityChange(qualityPreset === preset.id ? '' : preset.id)}
                disabled={disabled}
              >
                <span className="preset-icon">{preset.icon}</span>
                <span className="preset-name">{preset.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Frame rate preset */}
      <div className="settings-section">
        <h3 className="settings-title">帧率提升</h3>
        {!hasVideos ? (
          <p className="settings-hint">请先导入视频文件</p>
        ) : (
          <div className="preset-grid preset-grid-fps">
            {frameRatePresets.map((preset) => (
              <button
                key={preset.id}
                className={`preset-card ${frameRatePreset === preset.id ? 'selected' : ''}`}
                onClick={() => onFrameRateChange(frameRatePreset === preset.id ? '' : preset.id)}
                disabled={disabled}
              >
                <span className="preset-name">{preset.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Chinese subtitle toggle */}
      <div className="settings-section">
        <div className="toggle-row">
          <div className="toggle-info">
            <h3 className="settings-title" style={{ marginBottom: 2 }}>开启中文字幕</h3>
          </div>
          <button
            className={`toggle-btn ${subtitleEnabled ? 'toggle-on' : ''}`}
            onClick={() => onSubtitleChange(!subtitleEnabled)}
            disabled={disabled}
            role="switch"
            aria-checked={subtitleEnabled}
            aria-label="开启中文字幕"
          >
            <span className="toggle-knob" />
            <span className="toggle-label">{subtitleEnabled ? '开' : '关'}</span>
          </button>
        </div>
      </div>

      {/* Applied to all notice */}
      {videos.filter((v) => v.isValid).length > 1 && hasVideos && (
        <div className="settings-notice">
          以上参数将批量应用于所有已导入的有效视频
        </div>
      )}
    </div>
  );
}
