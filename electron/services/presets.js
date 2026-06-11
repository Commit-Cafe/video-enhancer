/**
 * Single source of truth for the preset catalogue.
 *
 * Why this file exists:
 *   - `taskQueue._resolveParams` and `timeEstimator._resolvePresetParams`
 *     used to maintain their own (slightly different) copies of the same map.
 *   - Drift between the two was an existing bug surface: a new preset had
 *     to be added in two places, and the time estimator would silently fall
 *     back to identity for any preset it didn't know about.
 *   - Both call sites now import from here.
 *
 * The renderer's display presets (in `src/utils/format.js`) intentionally
 * stay separate — that file also drives the UI cards (icons / descriptions
 * / source-resolution filtering), which is React-only and not needed in the
 * main process.
 */

/**
 * Build the static (non-source-dependent) quality preset list.
 * Caller provides sourceWidth/sourceHeight so that resolution-specific
 * targets (e.g. `1080p-to-4k` keeps `task.width` semantics on the bitrate-
 * only presets) resolve correctly.
 */
function buildQualityPresets(sourceWidth, sourceHeight) {
  return {
    'no-change': {
      targetWidth: sourceWidth,
      targetHeight: sourceHeight,
      label: '不调整画质',
      bitrateMultiplier: 1.0,
    },
    // New target-based IDs (frontend sends these)
    'to-1080p': {
      targetWidth: 1920,
      targetHeight: 1080,
      label: '提升至1080P',
      bitrateMultiplier: 1.0,
    },
    'to-1440p': {
      targetWidth: 2560,
      targetHeight: 1440,
      label: '提升至2K',
      bitrateMultiplier: 1.0,
    },
    'to-4k': {
      targetWidth: 3840,
      targetHeight: 2160,
      label: '提升至4K',
      bitrateMultiplier: 1.0,
    },
    // Legacy IDs (kept for backward compatibility)
    '1080p-to-4k': {
      targetWidth: 3840,
      targetHeight: 2160,
      label: '1080P→4K',
      bitrateMultiplier: 1.0,
    },
    '1080p-to-1440p': {
      targetWidth: 2560,
      targetHeight: 1440,
      label: '1080P→2K',
      bitrateMultiplier: 1.0,
    },
    '720p-to-1080p': {
      targetWidth: 1920,
      targetHeight: 1080,
      label: '720P→1080P',
      bitrateMultiplier: 1.0,
    },
    'bitrate-30': {
      targetWidth: sourceWidth,
      targetHeight: sourceHeight,
      label: '码率+30%',
      bitrateMultiplier: 1.3,
    },
    'bitrate-50': {
      targetWidth: sourceWidth,
      targetHeight: sourceHeight,
      label: '码率+50%',
      bitrateMultiplier: 1.5,
    },
    'bitrate-100': {
      targetWidth: sourceWidth,
      targetHeight: sourceHeight,
      label: '码率+100%',
      bitrateMultiplier: 2.0,
    },
    'hdr': {
      targetWidth: sourceWidth,
      targetHeight: sourceHeight,
      label: 'HDR转换',
      bitrateMultiplier: 1.3,
      hdr: true,
    },
  };
}

/**
 * Build the static frame-rate preset list.
 * `sourceFps` only matters for the `no-change` fallback.
 */
function buildFrameRatePresets(sourceFps) {
  return {
    // New target-based IDs (frontend sends these)
    'to-60fps': { targetFps: 60, label: '60fps' },
    'to-120fps': { targetFps: 120, label: '120fps' },
    // Legacy IDs (kept for backward compatibility)
    '30-to-60': { targetFps: 60, label: '30fps→60fps' },
    '24-to-60': { targetFps: 60, label: '24fps→60fps' },
    '30-to-120': { targetFps: 120, label: '30fps→120fps' },
    '60-to-120': { targetFps: 120, label: '60fps→120fps' },
    '24-to-48': { targetFps: 48, label: '24fps→48fps' },
    'no-change': { targetFps: sourceFps, label: '不调整帧率' },
  };
}

/**
 * Resolve a task to concrete processing parameters.
 * Falls back to the closest sensible default for unknown preset ids,
 * so a bad IPC payload doesn't crash the worker mid-batch.
 *
 * Returned shape:
 *   {
 *     sourceWidth, sourceHeight, sourceFps, sourceDuration, // from the input file
 *     qualityPreset, frameRatePreset,                       // full preset objects (label, hdr flag, etc.)
 *     targetWidth, targetHeight, targetFps,                  // flattened for callers that just need the numbers
 *   }
 * The flattened fields exist for backwards compatibility with call sites
 * that pre-date the shared module; prefer the nested objects when writing
 * new code so that label / hdr / bitrateMultiplier aren't lost.
 */
function resolveParams(task) {
  const quality = buildQualityPresets(task.width, task.height);
  const fps = buildFrameRatePresets(task.fps);

  const qualityPreset =
    quality[task.qualityPreset] || quality['no-change'];
  const frameRatePreset =
    fps[task.frameRatePreset] || fps['no-change'];

  return {
    sourceWidth: task.width,
    sourceHeight: task.height,
    sourceFps: task.fps,
    sourceDuration: task.duration,
    qualityPreset,
    frameRatePreset,
    targetWidth: qualityPreset.targetWidth,
    targetHeight: qualityPreset.targetHeight,
    targetFps: frameRatePreset.targetFps,
  };
}

module.exports = {
  buildQualityPresets,
  buildFrameRatePresets,
  resolveParams,
};
