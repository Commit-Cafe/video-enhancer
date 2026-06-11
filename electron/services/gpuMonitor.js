const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

/**
 * GPU Monitor for NVIDIA RTX 4060
 *
 * Uses nvidia-smi to query:
 *  - GPU name and driver version
 *  - VRAM usage
 *  - GPU utilization %
 *  - NVENC/NVDEC availability
 *  - CUDA availability
 */
class GpuMonitor {
  constructor() {
    this.nvidiaSmiPath = 'nvidia-smi';
    this._cache = null;
    this._cacheTime = 0;
    this._cacheTTL = 2000; // 2 seconds
  }

  async getStats() {
    const now = Date.now();
    if (this._cache && now - this._cacheTime < this._cacheTTL) {
      return this._cache;
    }

    const stats = {
      nvidiaAvailable: false,
      gpuName: null,
      driverVersion: null,
      cudaVersion: null,
      vramTotal: 0,
      vramUsed: 0,
      vramFree: 0,
      gpuUtilization: 0,
      nvencAvailable: false,
      nvdecAvailable: false,
      cudaAvailable: false,
      temperature: 0,
    };

    try {
      // Query GPU info
      const { stdout } = await execFileAsync(this.nvidiaSmiPath, [
        '--query-gpu=name,driver_version,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu',
        '--format=csv,noheader,nounits',
      ], { timeout: 5000 });

      const parts = stdout.trim().split(',').map((s) => s.trim());
      if (parts.length >= 7) {
        stats.nvidiaAvailable = true;
        stats.gpuName = parts[0];
        stats.driverVersion = parts[1];
        stats.vramTotal = parseInt(parts[2], 10);
        stats.vramUsed = parseInt(parts[3], 10);
        stats.vramFree = parseInt(parts[4], 10);
        stats.gpuUtilization = parseInt(parts[5], 10);
        stats.temperature = parseInt(parts[6], 10);
      }
    } catch (_) {
      // nvidia-smi not available
    }

    // NVENC/NVDEC available if nvidia-smi succeeded (GPU present implies NVENC/NVDEC on RTX)
    stats.nvencAvailable = stats.nvidiaAvailable;
    stats.nvdecAvailable = stats.nvidiaAvailable;

    // Check CUDA
    stats.cudaAvailable = stats.nvidiaAvailable;

    // Get CUDA version from driver
    try {
      const { stdout } = await execFileAsync(this.nvidiaSmiPath, ['--query=gpu.cuda_version', '--format=csv,noheader'], {
        timeout: 5000,
      });
      stats.cudaVersion = stdout.trim();
    } catch (_) {}

    this._cache = stats;
    this._cacheTime = now;
    return stats;
  }

  /**
   * Get a formatted summary for display.
   */
  async getSummary() {
    const stats = await this.getStats();
    return {
      available: stats.nvidiaAvailable,
      summary: stats.nvidiaAvailable
        ? `${stats.gpuName} | ${stats.gpuUtilization}% GPU | ${stats.vramUsed}/${stats.vramTotal}MB VRAM | ${stats.temperature}°C`
        : '未检测到 NVIDIA GPU',
      details: stats,
    };
  }
}

module.exports = GpuMonitor;
