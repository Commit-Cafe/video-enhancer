const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const util = require('util');
const { findBin, findModelDir } = require('./binPaths');

const execFileAsync = util.promisify(execFile);

/**
 * RIFE (Real-Time Intermediate Flow Estimation) Frame Interpolation Service
 *
 * Integrates with rife-ncnn-vulkan for GPU-accelerated frame interpolation.
 *
 * RTX 4060 benchmarks (approximate):
 *  - 1080p frame pair: ~0.015s
 *  - 4K frame pair: ~0.04s
 *
 * Supports:
 *  - 2x interpolation (e.g., 30fps -> 60fps, 24fps -> 48fps)
 *  - Multi-step interpolation for non-2x targets
 */
class RifeService {
  constructor() {
    this.binPath = findBin(
      ['rife-ncnn-vulkan.exe', 'rife.exe'],
      'rife-ncnn-vulkan'
    );
    this.modelDir = findModelDir();
  }

  async checkAvailable() {
    try {
      const { stdout, stderr } = await execFileAsync(this.binPath, ['-h'], { timeout: 10000 });
      const output = stdout + stderr;
      return output.includes('rife') || output.includes('interpolate');
    } catch (e) {
      const output = (e.stderr || '') + (e.stdout || '');
      return output.includes('rife') || output.includes('interpolate');
    }
  }

  /**
   * Calculate interpolation multiplier from source and target fps.
   */
  getInterpolationMultiplier(sourceFps, targetFps) {
    if (targetFps <= sourceFps) return 1;
    const ratio = targetFps / sourceFps;

    // Find the smallest power of 2 that covers the target
    // e.g., 30->60 = 2x, 24->60 = 2.5x -> use 2x multi-step
    if (ratio <= 2) return 2;
    if (ratio <= 4) return 4;
    return Math.pow(2, Math.ceil(Math.log2(ratio)));
  }

  /**
   * Determine number of RIFE passes needed.
   * Each pass does 2x interpolation.
   *
   * Examples:
   *  30fps -> 60fps: 1 pass (2x)
   *  24fps -> 60fps: 2 passes (2x = 48fps, then select 60/96 = blend or 2-pass with fps filter)
   *  30fps -> 120fps: 2 passes (2x each = 4x)
   */
  getPassCount(sourceFps, targetFps) {
    if (targetFps <= sourceFps) return 0;
    const ratio = targetFps / sourceFps;
    return Math.ceil(Math.log2(ratio));
  }

  /**
   * Process frames through RIFE interpolation.
   *
   * @param {string} inputDir  - Directory with source frames
   * @param {string} outputDir - Directory for interpolated frames
   * @param {object} opts      - Processing options
   * @param {function} onProgress - Progress callback
   */
  processFrames(inputDir, outputDir, opts = {}, onProgress = null, onSpawn = null) {
    const {
      multiplier = 2,     // 2x, 4x interpolation
      gpuId = 0,
      // This rife-ncnn-vulkan build has NO -t (tile size) flag — passing it
      // makes RIFE print its usage and exit non-zero, which surfaced as
      // "插帧失败" with the help text in the error. Instead, large source
      // resolutions are handled via -u (UHD mode), which internally picks a
      // bigger tile / lower-memory path. Kept in opts for API compat only.
      tileSize = 0,
      // sourceHeight lets us decide whether to enable UHD mode. Set by
      // processMultiPass from the task's resolution so we don't OOM on 4K.
      sourceHeight = 0,
      model = 'rife-v4.6',
    } = opts;

    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    // RIFE -m takes the full path to the model directory (e.g. models/rife-v4.6)
    const modelPath = this.modelDir
      ? path.join(this.modelDir, model)
      : model;

    const args = [
      '-i', inputDir,
      '-o', outputDir,
      '-m', modelPath,
      '-g', String(gpuId),
      '-j', '1:2:2',
    ];

    // UHD mode for ≥4K input (roughly 2160px tall). Without it RIFE OOMs on
    // RTX 4060 (8GB) at 4K. tileSize from opts is ignored — this build has
    // no -t flag.
    if (sourceHeight >= 2160) {
      args.push('-u');
    }

    // -n specifies target frame count multiplier. Append to end of args
    // rather than splicing at a fixed position so argument order changes
    // don't silently break.
    if (multiplier > 2) {
      args.push('-n', String(multiplier));
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(this.binPath, args);
      let stderrData = '';

      if (typeof onSpawn === 'function') {
        try { onSpawn(proc); } catch (_) { /* ignore hook errors */ }
      }

      const parseProgress = (text) => {
        // Parse progress: [1/1800] or frame 1/1800
        const progressMatch = text.match(/\[(\d+)\/(\d+)\]/);
        if (progressMatch && onProgress) {
          const current = parseInt(progressMatch[1], 10);
          const total = parseInt(progressMatch[2], 10);
          onProgress({
            phase: 'interpolate',
            currentFrame: current,
            totalFrames: total,
            progress: total > 0 ? current / total : 0,
          });
        }
      };

      proc.stdout.on('data', (data) => {
        const text = data.toString();
        parseProgress(text);
      });

      proc.stderr.on('data', (data) => {
        const text = data.toString();
        stderrData += text;
        parseProgress(text);
      });

      proc.on('close', (code) => {
        if (code === 0) {
          // After interpolation, we may need to adjust fps if target != 2x source
          resolve({ outputDir, multiplier });
        } else {
          reject(new Error(
            `RIFE failed with code ${code}: ${stderrData.slice(-500)}`
          ));
        }
      });

      proc.on('error', (err) => {
        reject(new Error(`Failed to start RIFE: ${err.message}`));
      });
    });
  }

  /**
   * Multi-pass interpolation for non-power-of-2 targets.
   * Each pass doubles the frame count.
   * onSpawn is forwarded to each pass so callers can kill the active child.
   */
  async processMultiPass(inputDir, outputDir, sourceFps, targetFps, opts = {}, onProgress = null, onSpawn = null) {
    const passCount = this.getPassCount(sourceFps, targetFps);
    if (passCount === 0) {
      // No interpolation needed
      return { outputDir: inputDir, multiplier: 1 };
    }

    let currentDir = inputDir;
    let currentMultiplier = 1;

    for (let pass = 0; pass < passCount; pass++) {
      const passOutputDir = pass === passCount - 1
        ? outputDir
        : `${outputDir}_pass${pass}`;

      const progressWrapper = onProgress
        ? (data) => {
            // Scale progress across passes
            const passProgress = data.progress / passCount;
            const totalProgress = (pass / passCount) + passProgress;
            onProgress({
              ...data,
              phase: 'interpolate',
              pass: pass + 1,
              totalPasses: passCount,
              progress: totalProgress,
            });
          }
        : null;

      // Forward the same onSpawn to every pass so the latest active proc
      // is always what the caller has a handle on.
      const spawnWrapper = onSpawn
        ? (proc) => { try { onSpawn(proc); } catch (_) {} }
        : null;

      await this.processFrames(currentDir, passOutputDir, {
        ...opts,
        multiplier: 2,
        // sourceHeight is forwarded so each pass can re-evaluate UHD mode
        // against the (doubled) frame count; resolution is unchanged across
        // passes so the same flag decision applies.
        sourceHeight: opts.sourceHeight || 0,
      }, progressWrapper, spawnWrapper);

      currentMultiplier *= 2;

      // Clean up intermediate directory
      if (currentDir !== inputDir) {
        try {
          fs.rmSync(currentDir, { recursive: true });
        } catch (_) {}
      }
      currentDir = passOutputDir;
    }

    return { outputDir: currentDir, multiplier: currentMultiplier };
  }
}

module.exports = RifeService;
