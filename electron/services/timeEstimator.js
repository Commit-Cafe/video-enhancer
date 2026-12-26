/**
 * Time Estimator for Video Enhancement Tasks
 *
 * Based on RTX 4060 benchmark data:
 *
 * Real-ESRGAN processing rates (seconds per frame):
 *   1080p -> 4K (x4):   ~0.12s/frame
 *   1080p -> 1440p (x2): ~0.06s/frame
 *   720p -> 1080p (x2):  ~0.04s/frame
 *   4K input -> 4K (identity): negligible
 *
 * RIFE interpolation rates (seconds per frame pair):
 *   1080p resolution:  ~0.015s/frame
 *   1440p resolution:  ~0.025s/frame
 *   4K resolution:     ~0.04s/frame
 *
 * FFmpeg NVDEC decode:   ~2x realtime
 * FFmpeg NVENC encode:   ~3x realtime
 * Audio mux:             ~5 seconds flat
 *
 * Target accuracy: within 15% of actual processing time
 */

const { resolveParams } = require('./presets');

// Base processing rates in seconds per frame (RTX 4060)
const BENCHMARKS = {
  esrgan: {
    x2_720p: 0.035,    // 720p -> 1080p (x2)
    x2_1080p: 0.058,   // 1080p -> 1440p (x2)
    x4_1080p: 0.120,   // 1080p -> 4K (x4)
    x2_1440p: 0.095,   // 1440p -> some intermediate
  },
  rife: {
    at_720p: 0.012,
    at_1080p: 0.016,
    at_1440p: 0.025,
    at_4k: 0.040,
  },
  ffmpeg: {
    decodeMultiplier: 0.5,  // 0.5 * duration for NVDEC
    encodeMultiplier: 0.35, // 0.35 * duration for NVENC
    muxSeconds: 5,
  },
};

class TimeEstimator {
  constructor() {
    this.benchmarks = BENCHMARKS;
  }

  /**
   * Estimate total processing time for a single task.
   *
   * @param {object} task - Task definition
   * @returns {object} { totalSeconds, breakdown: { decode, upscale, interpolate, encode, mux } }
   */
  estimateTask(task) {
    const {
      width: sourceWidth,
      height: sourceHeight,
      fps: sourceFps,
      duration,
    } = task;

    // Presets come from the shared catalogue so estimator and worker
    // never disagree about what a preset id means.
    const params = resolveParams(task);
    const { qualityPreset } = params;
    const totalSourceFrames = Math.ceil(sourceFps * duration);

    const needsUpscale = params.targetWidth > sourceWidth || params.targetHeight > sourceHeight;
    const needsInterpolate = params.targetFps > sourceFps;
    const needsSubtitle = !!task.subtitleEnabled;
    // Bitrate / HDR presets trigger a full NVENC re-encode even though
    // they don't change resolution or fps. Must mirror taskQueue's logic
    // or the estimate would silently under-count these presets.
    const needsReencode =
      !needsUpscale && !needsInterpolate && !needsSubtitle &&
      ((qualityPreset.bitrateMultiplier && qualityPreset.bitrateMultiplier > 1) ||
       qualityPreset.hdr === true);

    // 如果无需任何处理，返回 ~0
    if (!needsUpscale && !needsInterpolate && !needsSubtitle && !needsReencode) {
      return {
        totalSeconds: 0,
        formatted: '0秒',
        breakdown: { decode: 0, upscale: 0, interpolate: 0, subtitle: 0, encode: 0, mux: 0 },
      };
    }

    // Phase 1: Decode (only when we go through the frame pipeline)
    const decodeTime = needsUpscale || needsInterpolate
      ? duration * this.benchmarks.ffmpeg.decodeMultiplier
      : 0;

    // Phase 2: Upscale (Real-ESRGAN)
    let upscaleTime = 0;
    if (needsUpscale) {
      const scaleFactor = Math.max(
        params.targetWidth / sourceWidth,
        params.targetHeight / sourceHeight
      );
      const esrganRate = this._getEsrganRate(sourceWidth, sourceHeight, scaleFactor);
      upscaleTime = totalSourceFrames * esrganRate;
    }

    // Phase 3: Frame interpolation (RIFE)
    let interpolateTime = 0;
    const targetFps = params.targetFps;
    if (needsInterpolate) {
      const rifeRate = this._getRifeRate(params.targetWidth, params.targetHeight);
      const interpolationRatio = targetFps / sourceFps;
      const passes = Math.ceil(Math.log2(interpolationRatio));

      // After upscale, we have totalSourceFrames at target resolution
      // Each pass doubles frames: pass 1 processes totalSourceFrames pairs
      let framesToProcess = totalSourceFrames;
      for (let p = 0; p < passes; p++) {
        interpolateTime += framesToProcess * rifeRate;
        framesToProcess *= 2;
      }
    }

    // Phase 4: Subtitle (ASR → SRT → translate to Chinese)
    // Two sub-steps: speech recognition (SenseVoiceSmall) + LLM translation
    // (HY-MT1.5-1.8B for ja/en→zh). The translation pass is the heavier one.
    let subtitleTime = 0;
    if (needsSubtitle) {
      // ASR ≈ 0.08x realtime, translation ≈ 0.12x realtime on RTX 4060
      subtitleTime = duration * 0.08 + duration * 0.12;
    }

    // Phase 5: Encode
    // - Frame pipeline (upscale/interpolate): full encode of the output
    // - Bitrate / HDR preset: full re-encode of the source at NVENC rate
    // - Subtitle-only: lighter burn-in
    const encodeTime = (needsUpscale || needsInterpolate)
      ? duration * this.benchmarks.ffmpeg.encodeMultiplier
      : needsReencode
        ? duration * this.benchmarks.ffmpeg.encodeMultiplier
        : (needsSubtitle ? duration * 0.15 : 0);

    // Phase 6: Mux audio
    // The frame pipeline and subtitle-burn branch produce a silent video
    // that needs a separate audio-mux pass. The re-encode branch (bitrate /
    // HDR) muxes audio inline, so there's no standalone mux phase there.
    const muxTime = needsReencode ? 0 : this.benchmarks.ffmpeg.muxSeconds;

    // Add 10% overhead for disk I/O and process startup
    const subtotal = decodeTime + upscaleTime + interpolateTime + subtitleTime + encodeTime + muxTime;
    const totalSeconds = subtotal * 1.10;

    return {
      totalSeconds: Math.round(totalSeconds),
      formatted: this._formatTime(totalSeconds),
      breakdown: {
        decode: Math.round(decodeTime),
        upscale: Math.round(upscaleTime),
        interpolate: Math.round(interpolateTime),
        subtitle: Math.round(subtitleTime),
        encode: Math.round(encodeTime),
        mux: Math.round(muxTime),
      },
    };
  }

  /**
   * Estimate batch processing time (tasks run sequentially).
   */
  estimateBatch(tasks) {
    let totalSeconds = 0;
    const breakdown = { decode: 0, upscale: 0, interpolate: 0, subtitle: 0, encode: 0, mux: 0 };
    const estimates = [];

    for (const task of tasks) {
      const estimate = this.estimateTask(task);
      estimates.push({
        taskId: task.id,
        ...estimate,
      });
      totalSeconds += estimate.totalSeconds;
      if (estimate.breakdown) {
        breakdown.decode += estimate.breakdown.decode || 0;
        breakdown.upscale += estimate.breakdown.upscale || 0;
        breakdown.interpolate += estimate.breakdown.interpolate || 0;
        breakdown.subtitle += estimate.breakdown.subtitle || 0;
        breakdown.encode += estimate.breakdown.encode || 0;
        breakdown.mux += estimate.breakdown.mux || 0;
      }
    }

    return {
      totalSeconds: Math.round(totalSeconds),
      formatted: this._formatTime(totalSeconds),
      taskCount: tasks.length,
      breakdown,
      estimates,
    };
  }

  _getEsrganRate(width, height, scale) {
    const pixels = width * height;
    if (scale >= 4) {
      if (pixels <= 1280 * 720) return this.benchmarks.esrgan.x2_1080p * 2;
      return this.benchmarks.esrgan.x4_1080p;
    }
    // scale = 2
    if (pixels <= 1280 * 720) return this.benchmarks.esrgan.x2_720p;
    return this.benchmarks.esrgan.x2_1080p;
  }

  _getRifeRate(width, height) {
    const pixels = width * height;
    if (pixels <= 1280 * 720) return this.benchmarks.rife.at_720p;
    if (pixels <= 1920 * 1080) return this.benchmarks.rife.at_1080p;
    if (pixels <= 2560 * 1440) return this.benchmarks.rife.at_1440p;
    return this.benchmarks.rife.at_4k;
  }

  _formatTime(seconds) {
    if (seconds < 60) return `${Math.round(seconds)}秒`;
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    if (m < 60) return `${m}分${s}秒`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return `${h}小时${rm}分`;
  }
}

module.exports = TimeEstimator;
