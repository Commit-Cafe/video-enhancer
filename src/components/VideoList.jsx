import React from 'react';
import { formatFileSize, formatDuration, getResolutionLabel } from '../utils/format';

export default function VideoList({ videos, onRemove, disabled }) {
  if (videos.length === 0) return null;

  const validCount = videos.filter((v) => v.isValid).length;
  const invalidCount = videos.length - validCount;

  return (
    <div className="video-list">
      <div className="section-header">
        <h3>已导入视频 ({videos.length})</h3>
        {invalidCount > 0 && (
          <span className="badge-warning">{invalidCount} 个文件存在问题</span>
        )}
      </div>

      <div className="video-items">
        {videos.map((video, idx) => (
          <div
            key={video.filePath}
            className={`video-item ${video.isValid ? '' : 'invalid'}`}
          >
            <div className="video-item-index">{idx + 1}</div>
            <div className="video-item-info">
              <div className="video-item-name" title={video.filePath}>
                {video.fileName}
              </div>
              {video.isValid ? (
                <div className="video-item-meta">
                  <span className="meta-tag">{getResolutionLabel(video.width, video.height)}</span>
                  <span className="meta-tag">{video.fps}fps</span>
                  <span className="meta-tag">{formatDuration(video.duration)}</span>
                  <span className="meta-tag">{formatFileSize(video.fileSize)}</span>
                  <span className="meta-tag codec">{video.codec}</span>
                </div>
              ) : (
                <div className="video-item-errors">
                  {(video.errors || ['未知错误']).map((e, i) => (
                    <span key={i} className="error-text">{e}</span>
                  ))}
                </div>
              )}
            </div>
            {!disabled && (
              <button
                className="btn-remove"
                onClick={() => onRemove(video.filePath)}
                title="移除"
                aria-label={`移除视频 ${video.fileName}`}
              >
                ✕
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
