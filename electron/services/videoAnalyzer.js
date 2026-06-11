const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const util = require('util');
const { findBin } = require('./binPaths');

const execFileAsync = util.promisify(execFile);

const MAX_DURATION_MINUTES = 30;

class VideoAnalyzer {
  constructor() {
    this.ffmpegPath = findBin(['ffmpeg.exe', 'ffmpeg'], 'ffmpeg');
    this.ffprobePath = findBin(['ffprobe.exe', 'ffprobe'], 'ffprobe');
  }

  async analyze(filePath) {
    const result = {
      filePath,
      fileName: path.basename(filePath),
      fileSize: 0,
      duration: 0,
      durationFormatted: '',
      width: 0,
      height: 0,
      resolution: '',
      fps: 0,
      codec: '',
      bitrate: 0,
      isValid: true,
      errors: [],
    };

    // File size
    try {
      const stat = fs.statSync(filePath);
      result.fileSize = stat.size;
    } catch (err) {
      result.isValid = false;
      result.errors.push('无法读取文件信息');
      return result;
    }

    // Probe video metadata via ffprobe
    try {
      const { stdout } = await execFileAsync(this.ffprobePath, [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        filePath,
      ], { timeout: 30000 });

      const probe = JSON.parse(stdout);

      // Get video stream
      const videoStream = (probe.streams || []).find(
        (s) => s.codec_type === 'video'
      );

      if (!videoStream) {
        result.isValid = false;
        result.errors.push('未找到视频流');
        return result;
      }

      // Duration
      result.duration = parseFloat(probe.format?.duration || videoStream.duration || 0);
      const durationMinutes = result.duration / 60;

      if (durationMinutes <= 0) {
        result.isValid = false;
        result.errors.push('无法获取视频时长');
      } else if (durationMinutes > MAX_DURATION_MINUTES) {
        result.isValid = false;
        result.errors.push(
          `视频时长 ${durationMinutes.toFixed(1)} 分钟超过 ${MAX_DURATION_MINUTES} 分钟限制`
        );
      }

      result.durationFormatted = this._formatDuration(result.duration);

      // Resolution
      result.width = videoStream.width || 0;
      result.height = videoStream.height || 0;
      result.resolution = `${result.width}x${result.height}`;

      // FPS
      const rFrameRate = videoStream.r_frame_rate;
      if (rFrameRate) {
        const [num, den] = rFrameRate.split('/').map(Number);
        result.fps = den ? Math.round((num / den) * 100) / 100 : num;
      } else if (videoStream.avg_frame_rate) {
        const [num, den] = videoStream.avg_frame_rate.split('/').map(Number);
        result.fps = den ? Math.round((num / den) * 100) / 100 : num;
      }

      // Codec
      result.codec = videoStream.codec_name || 'unknown';

      // Bitrate
      result.bitrate = parseInt(probe.format?.bit_rate || '0', 10);
    } catch (err) {
      result.isValid = false;
      result.errors.push(`分析失败: ${err.message}`);
    }

    return result;
  }

  _formatDuration(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${m}:${String(s).padStart(2, '0')}`;
  }
}

module.exports = VideoAnalyzer;
