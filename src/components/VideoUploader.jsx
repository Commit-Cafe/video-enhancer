import React, { useState, useCallback } from 'react';
import { getElectronAPI } from '../lib/electron.js';
import { VIDEO_EXT_PATTERN } from '../constants/videoFormats.js';

export default function VideoUploader({ onImport, onImportFolder, onDrop, disabled }) {
  const [isDragging, setIsDragging] = useState(false);

  const handleDragOver = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!disabled) setIsDragging(true);
  }, [disabled]);

  const handleDragLeave = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (disabled) return;

    const files = Array.from(e.dataTransfer.files);
    const videoFiles = files
      .filter((f) => VIDEO_EXT_PATTERN.test(f.name))
      .map((f) => getElectronAPI().getPathForFile(f) || '')
      .filter(Boolean);

    if (videoFiles.length > 0) {
      onDrop(videoFiles);
    }
  }, [disabled, onDrop]);

  return (
    <div
      className={`video-uploader ${isDragging ? 'dragging' : ''} ${disabled ? 'disabled' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="uploader-content">
        <div className="uploader-icon">📁</div>
        <p className="uploader-text">
          拖拽视频文件到此处，或点击下方按钮选择
        </p>
        <div className="uploader-buttons">
          <button
            className="btn-import"
            onClick={onImport}
            disabled={disabled}
          >
            选择视频文件
          </button>
          <button
            className="btn-import btn-import-folder"
            onClick={onImportFolder}
            disabled={disabled}
          >
            选择文件夹
          </button>
        </div>
      </div>
    </div>
  );
}
