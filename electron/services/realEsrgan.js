const { spawn, execFile } = require('child_process');
const fs = require('fs');
const util = require('util');
const { findBin, findModelDir } = require('./binPaths');

const execFileAsync = util.promisify(execFile);

/**
 * Real-ESRGAN Service
 *
 * Integrates with realesrgan-ncnn-vulkan (or TensorRT variant) for GPU-accelerated
 * image super-resolution. Processes extracted video frames in batch.
 *
 * Supported models:
 *  - realesrgan-x4plus (4x upscale, general)
 *  - realesrgan-x2plus (2x upscale, general)
 *  - realesrgan-animevideov3 (video optimized, 4x)
 *
 * RTX 4060 benchmarks (approximate):
 *  - 1080p -> 4K (x4): ~0.12s/frame
 *  - 1080p -> 1440p (x2): ~0.06s/frame
 */
class RealEsrganService {
  constructor() {
    this.binPath = findBin(
      ['realesrgan-ncnn-vulkan.exe', 'realesrgan.exe'],
      'realesrgan-ncnn-vulkan'
    );
    this.modelDir = findModelDir();
  }

  async checkAvailable() {
    try {
      // ncnn-vulkan tools output help to stderr and exit with non-zero code
      const { stdout, stderr } = await execFileAsync(this.binPath, ['-h'], { timeout: 10000 });
      const output = stdout + stderr;
      return output.includes('realesrgan');
    } catch (e) {
      // Even on non-zero exit, the help text is in stderr
      const output = (e.stderr || '') + (e.stdout || '');
      return output.includes('realesrgan');
    }
  }

  /**
   * Get the appropriate model name based on scale factor and content type.
   */
  getModelName(scaleFactor, isAnime = false) {
    if (scaleFactor === 2) return 'realesr-animevideov3-x2';
    if (scaleFactor === 3) return 'realesr-animevideov3-x3';
    if (scaleFactor === 4) return isAnime ? 'realesrgan-x4plus-anime' : 'realesrgan-x4plus';
    return 'realesrgan-x4plus';
  }

  /**
   * Get scale factor from input and target resolution.
   */
  getScaleFactor(inputWidth, inputHeight, targetWidth, targetHeight) {
    const widthScale = targetWidth / inputWidth;
    const heightScale = targetHeight / inputHeight;
    const scale = Math.max(widthScale, heightScale);

    if (scale <= 1) return 1; // No upscale needed (bitrate-only / HDR presets)
    if (scale <= 3) return 2; // 2x + lanczos is faster and nearly as good as 4x + downscale
    return 4;
  }

  /**
   * Pick the -j load:process:save thread config based on scale factor and
   * tile size.
   *
   * Real-ESRGAN's `-j` controls parallelism for the three pipeline stages
   * (decode PNG → GPU inference → encode PNG). Larger outputs make the GPU
   * stage dominant, so more process workers keep the GPU saturated while the
   * CPU handles PNG I/O in parallel. Tuned conservatively for 8GB VRAM:
   * x4 upscale is the heaviest (fewer workers to avoid VRAM pressure),
   * x2 upscale can afford more.
   *
   * Format is `load:process:save`.
   */
  _getThreadConfig(scaleFactor, tileSize) {
    // tileSize 0 means "auto" (whole image per tile). Small images / large
    // tiles → few tiles → don't fan out a huge process pool.
    if (scaleFactor >= 4) return '1:4:2';  // 4K output: heavy GPU work, 4 workers
    if (scaleFactor === 3) return '1:4:2';
    return '1:3:2';                          // 2x upscale: lighter, 3 workers
  }

  /**
   * Process a directory of frames through Real-ESRGAN.
   *
   * @param {string} inputDir  - Directory containing source frames
   * @param {string} outputDir - Directory for upscaled frames
   * @param {object} opts      - Processing options
   * @param {function} onProgress - Progress callback
   */
  processFrames(inputDir, outputDir, opts = {}, onProgress = null, onSpawn = null) {
    const {
      scaleFactor = 4,
      model = null,
      gpuId = 0,
      tileSize = 400,  // Safe default; CLI overrides per scale factor
      // -j load:process:save thread config. RTX 4060 (8GB VRAM) can keep the
      // GPU fed with more concurrent tiles than the conservative 1:2:2 we
      // used before. Bigger output frames benefit from more process workers
      // because each tile spends longer on the GPU and the CPU-side pipeline
      // (PNG load/save) becomes the bottleneck. Caller may override.
      threadConfig = null,
    } = opts;

    const modelName = model || this.getModelName(scaleFactor);
    const jobs = threadConfig || this._getThreadConfig(scaleFactor, tileSize);

    // Ensure output directory exists
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const args = [
      '-i', inputDir,
      '-o', outputDir,
      '-s', String(scaleFactor),
      '-n', modelName,
      '-g', String(gpuId),
      '-t', String(tileSize),
      '-j', jobs,
      '-f', 'png',
    ];

    if (this.modelDir) {
      args.push('-m', this.modelDir);
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(this.binPath, args);
      let stderrData = '';

      if (typeof onSpawn === 'function') {
        try { onSpawn(proc); } catch (_) { /* ignore hook errors */ }
      }

      const parseProgress = (text) => {
        // realesrgan-ncnn-vulkan outputs progress like:
        // [1/1800] done
        const progressMatch = text.match(/\[(\d+)\/(\d+)\]/);
        if (progressMatch && onProgress) {
          const current = parseInt(progressMatch[1], 10);
          const total = parseInt(progressMatch[2], 10);
          onProgress({
            phase: 'upscale',
            currentFrame: current,
            totalFrames: total,
            progress: total > 0 ? current / total : 0,
          });
        }
      };

      proc.stdout.on('data', (data) => {
        parseProgress(data.toString());
      });

      proc.stderr.on('data', (data) => {
        const text = data.toString();
        stderrData += text;
        parseProgress(text);
      });

      proc.on('close', (code) => {
        if (code === 0) {
          resolve({ outputDir, scaleFactor });
        } else {
          reject(new Error(
            `Real-ESRGAN failed with code ${code}: ${stderrData.slice(-500)}`
          ));
        }
      });

      proc.on('error', (err) => {
        reject(new Error(`Failed to start Real-ESRGAN: ${err.message}`));
      });
    });
  }
}

module.exports = RealEsrganService;
