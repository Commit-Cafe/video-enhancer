/**
 * Format file size to human-readable string.
 */
export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

/**
 * Format seconds to mm:ss or hh:mm:ss.
 */
export function formatDuration(totalSeconds) {
  const s = Math.floor(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${m}:${String(sec).padStart(2, '0')}`;
}

/**
 * Format seconds to human-readable Chinese.
 */
export function formatTimeEstimate(seconds) {
  if (seconds < 60) return `${Math.round(seconds)}秒`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m < 60) return `${m}分${s}秒`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}小时${rm}分`;
}

/**
 * Get resolution label from width x height.
 */
export function getResolutionLabel(width, height) {
  const minDim = Math.min(width, height);
  const pixels = width * height;

  if (pixels >= 3840 * 2160 * 0.85 && minDim >= 1080) return '4K';
  if (pixels >= 2560 * 1440 * 0.85 && minDim >= 720) return '2K';
  if (pixels >= 1920 * 1080 * 0.85 && minDim >= 540) return '1080P';
  if (pixels >= 1280 * 720 * 0.85 && minDim >= 360) return '720P';
  if (pixels >= 854 * 480 * 0.85 && minDim >= 240) return '480P';
  return `${width}×${height}`;
}

/**
 * Get quality preset options based on source resolution.
 *
 * Uses target-resolution-based logic: show "提升至 1080P / 2K / 4K"
 * whenever the source is below the target in at least one dimension.
 */
export function getQualityPresets(sourceWidth, sourceHeight) {
  const presets = [];

  // No quality adjustment option
  presets.push({
    id: 'no-change',
    name: '不调整画质',
    description: '',
    icon: '⏸',
  });

  // Super resolution — target-based: show if source < target in either dimension
  if (sourceWidth < 1920 || sourceHeight < 1080) {
    presets.push({
      id: 'to-1080p',
      name: '提升至 1080P',
      description: '将视频提升至1080P分辨率 (1920×1080)',
      icon: '⬆',
    });
  }

  if (sourceWidth < 2560 || sourceHeight < 1440) {
    presets.push({
      id: 'to-1440p',
      name: '提升至 2K',
      description: '将视频提升至2K分辨率 (2560×1440)',
      icon: '⬆',
    });
  }

  if (sourceWidth < 3840 || sourceHeight < 2160) {
    presets.push({
      id: 'to-4k',
      name: '提升至 4K',
      description: '将视频提升至4K分辨率 (3840×2160)',
      icon: '🔼',
    });
  }

  // Bitrate enhancement options
  presets.push({
    id: 'bitrate-30',
    name: '码率提升 30%',
    description: '在保持原分辨率的基础上提升码率，改善画质细节',
    icon: '📊',
  });
  presets.push({
    id: 'bitrate-50',
    name: '码率提升 50%',
    description: '中等码率提升，显著改善画质',
    icon: '📊',
  });
  presets.push({
    id: 'bitrate-100',
    name: '码率提升 100%',
    description: '码率翻倍，最大程度保留画质细节',
    icon: '📊',
  });

  // HDR conversion
  presets.push({
    id: 'hdr',
    name: 'HDR 转换',
    description: '将SDR视频转换为HDR，增强色彩和亮度范围',
    icon: '🎨',
  });

  return presets;
}

/**
 * Get frame rate preset options based on source fps.
 *
 * Uses raw sourceFps (not rounded) for comparison so that
 * 59.94 fps NTSC content still shows the 60 fps option.
 */
export function getFrameRatePresets(sourceFps) {
  const presets = [];
  const fps = sourceFps || 30;

  // Source < 60 fps → offer 60fps upgrade
  if (fps < 60) {
    presets.push({
      id: 'to-60fps',
      name: '60fps',
      description: '',
      targetFps: 60,
    });
  }

  // Source < 120 fps → offer 120fps upgrade
  if (fps < 120) {
    presets.push({
      id: 'to-120fps',
      name: '120fps',
      description: '',
      targetFps: 120,
    });
  }

  // Source <= 24 fps → also offer 48fps (2×, most efficient interpolation)
  if (fps <= 24) {
    presets.push({
      id: '24-to-48',
      name: '48fps',
      description: '',
      targetFps: 48,
    });
  }

  // Always offer "no change"
  presets.push({
    id: 'no-change',
    name: '不调整帧率',
    description: '保持原始帧率不变',
    targetFps: sourceFps,
  });

  return presets;
}

/**
 * Task status labels.
 */
export const STATUS_LABELS = {
  queued: '排队中',
  processing: '处理中',
  complete: '已完成',
  error: '失败',
  cancelled: '已取消',
  paused: '已暂停',
};

export const PHASE_LABELS = {
  decode: '解码视频帧',
  upscale: '画质超分处理',
  interpolate: '帧率插值处理',
  subtitle: '生成中文字幕',
  encode: '编码输出视频',
  mux: '合成音轨',
};
