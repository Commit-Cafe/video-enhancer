import React from 'react';

export default function OutputSettings({ outputDir, onSelectDir, disabled }) {
  return (
    <div className="output-settings">
      <h3 className="settings-title">输出设置</h3>
      <div className="output-dir-row">
        <span className="output-dir-label">输出目录:</span>
        <span className="output-dir-path" title={outputDir}>
          {outputDir || '未选择'}
        </span>
        <button
          className="btn-select-dir"
          onClick={onSelectDir}
          disabled={disabled}
        >
          选择目录
        </button>
      </div>
    </div>
  );
}
