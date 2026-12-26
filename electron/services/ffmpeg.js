const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const util = require('util');
const { findBin } = require('./binPaths');

const execFileAsync = util.promisify(execFile);

// PNG file signature — used to split a continuous PNG stream into individual files.
// The PNG spec guarantees this 8-byte sequence only appears at the start of each PNG.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

class FFmpegService {
  constructor() {
    this.ffmpegPath = findBin(['ffmpeg.exe', 'ffmpeg'], 'ffmpeg');
    this.ffprobePath = findBin(['ffprobe.exe', 'ffprobe'], 'ffprobe');
  }

  async checkAvailable() {
    try {
      const { stdout } = await execFileAsync(this.ffmpegPath, ['-version'], {
        timeout: 10000,
      });
      const versionMatch = stdout.match(/ffmpeg version (\S+)/);
      return {
        available: true,
        version: versionMatch ? versionMatch[1] : 'unknown',
      };
    } catch {
      return { available: false, version: null };
    }
  }

  /**
   * Build FFmpeg arguments for video enhancement pipeline.
   *
   * Pipeline: Decode (NVDEC) -> Real-ESRGAN upscale -> RIFE interpolate -> Encode (NVENC)
   *
   * Since Real-ESRGAN and RIFE run as separate processes on extracted frames,
   * FFmpeg is used for:
   *  1. Extracting frames (GPU-accelerated decode)
   *  2. Encoding final video from processed frames (GPU-accelerated encode)
   */
  buildDecodeArgs(inputPath) {
    // Use image2pipe to output PNG frames through stdout.
    // This avoids the image2 muxer's %08d.png pattern which is broken
    // on some Windows FFmpeg builds.
    //
    // -hwaccel cuda: decode on NVDEC instead of the CPU. PNG encoding still
    //   runs on the CPU (there's no GPU PNG encoder), but moving the H.264/
    //   HEVC decode off the CPU removes a bottleneck and frees cycles for the
    //   PNG encode that follows. We DON'T pin -hwaccel_output_format cuda
    //   here because the frames need to come back to host memory to be
    //   written as PNG — keeping the default (system memory) output avoids a
    //   pointless GPU→CPU copy.
    const args = [
      '-hide_banner',
      '-loglevel', 'info',
      '-hwaccel', 'cuda',
      '-i', inputPath,
      '-f', 'image2pipe',
      '-c:v', 'png',
      '-',
    ];
    return args;
  }

  /**
   * Encode final video from processed frames with NVENC.
   */
  buildEncodeArgs(framesDir, outputPath, opts = {}) {
    const {
      width = 3840,
      height = 2160,
      fps = 60,
      scaleWidth = width,
      scaleHeight = height,
      scaleFps = 0,
      bitrate = null,
      codec = 'h264',
      hdr = false,
    } = opts;

    const encoder = codec === 'hevc' ? 'hevc_nvenc' : 'h264_nvenc';

    // Use glob pattern for input — FFmpeg 4.4+ supports this on all platforms.
    // Fallback to image2 demuxer with %08d pattern.
    const args = [
      '-hide_banner',
      '-loglevel', 'info',
      '-framerate', String(fps),
      '-i', path.join(framesDir, '%08d.png'),
      // Let NVENC pick its own thread count. The image2 demuxer + PNG decode
      // are CPU-bound; -threads 0 lets FFmpeg parallelize frame reads/decodes
      // across cores so the GPU encoder isn't starved waiting on PNG I/O.
      '-threads', '0',
    ];
    const filters = [];
    const needScale = scaleWidth !== width || scaleHeight !== height;
    if (needScale) {
      filters.push(`scale=${scaleWidth}:${scaleHeight}:flags=lanczos`);
    }
    const needFps = scaleFps > 0 && scaleFps !== fps;
    if (needFps) {
      filters.push(`fps=${scaleFps}`);
    }
    if (filters.length > 0) {
      args.push('-vf', filters.join(','));
    }

    args.push('-c:v', encoder, '-pix_fmt', hdr ? 'p010le' : 'yuv420p');

    // Bitrate
    if (bitrate) {
      args.push('-b:v', `${bitrate}k`);
      args.push('-maxrate', `${Math.round(bitrate * 1.2)}k`);
      args.push('-bufsize', `${Math.round(bitrate * 2)}k`);
    } else {
      args.push('-cq', '20'); // Constant quality for NVENC
      args.push('-preset', 'p4'); // Balance speed/quality
    }

    // HDR metadata
    if (hdr) {
      args.push('-color_primaries', 'bt2020');
      args.push('-color_trc', 'smpte2084');
      args.push('-colorspace', 'bt2020nc');
    }

    args.push('-y', outputPath);
    return args;
  }

  /**
   * Extract frames from video by piping PNG frames through stdout.
   *
   * Uses image2pipe instead of the image2 muxer with %08d.png pattern,
   * because some Windows FFmpeg builds cannot initialize the image2 muxer
   * for that pattern (returns EINVAL "Invalid argument").
   *
   * PNG frames are split on their 8-byte signature boundary, which the PNG
   * spec guarantees only occurs at the start of each file.
   */
  extractFrames(inputPath, outputDir, totalFrames, onProgress, onSpawn) {
    return new Promise((resolve, reject) => {
      const args = this.buildDecodeArgs(inputPath);

      const proc = spawn(this.ffmpegPath, args);
      let stderrData = '';
      let frameBuffer = Buffer.alloc(0);
      let frameIndex = 0;
      let lastSigPos = -1; // position of the most-recent PNG signature

      if (typeof onSpawn === 'function') {
        try { onSpawn(proc); } catch (_) { /* ignore hook errors */ }
      }

      proc.stdout.on('data', (chunk) => {
        // NOTE: this handler runs once per stdout 'data' event. The buffer
        // scan MUST be incremental (start from `searchFrom`, not 0), and the
        // buffer MUST be trimmed after each event — otherwise old PNG
        // signatures pile up and get re-matched on every chunk, producing a
        // quadratic explosion of duplicate / 0-byte frame files.
        frameBuffer = frameBuffer.length
          ? Buffer.concat([frameBuffer, chunk])
          : chunk;

        // Scan for PNG signatures to find frame boundaries.
        // Each PNG signature marks the START of a new frame. When we find the
        // N+1-th signature, the bytes from the N-th signature up to (but not
        // including) the N+1-th are one complete PNG file.
        //
        // `searchFrom` is always > the position of the signature we just
        // emitted, so we never re-match a signature we already processed.
        let searchFrom = 0;
        while (true) {
          const sigPos = frameBuffer.indexOf(PNG_SIGNATURE, searchFrom);
          if (sigPos === -1) break;

          if (lastSigPos >= 0) {
            // Complete frame: bytes [lastSigPos, sigPos) form one PNG.
            const pngData = frameBuffer.slice(lastSigPos, sigPos);
            if (pngData.length > 0) {
              const framePath = path.join(outputDir, String(frameIndex).padStart(8, '0') + '.png');
              fs.writeFileSync(framePath, pngData);
              frameIndex++;

              if (onProgress && totalFrames > 0) {
                onProgress({
                  phase: 'decode',
                  currentFrame: frameIndex,
                  totalFrames,
                  progress: Math.min(frameIndex / totalFrames, 1),
                });
              }
            }
          }
          lastSigPos = sigPos;
          // Advance past THIS signature so the next indexOf can't match it
          // again. sigPos+1 (not +8) is fine — indexOf won't re-match the
          // leading byte at sigPos, and we need the remaining 7 signature
          // bytes to stay in case they form part of the next match window.
          searchFrom = sigPos + 1;
        }

        // Trim everything we've already written to disk. Only the in-progress
        // tail (from the last seen signature onward) needs to stay buffered
        // until the next signature arrives and completes it.
        if (lastSigPos >= 0) {
          frameBuffer = frameBuffer.slice(lastSigPos);
          lastSigPos = 0;
        }
      });

      proc.stderr.on('data', (data) => {
        const text = data.toString();
        stderrData += text;

        // Also parse frame progress from stderr as fallback
        const frameMatch = text.match(/frame=\s*(\d+)/);
        if (frameMatch && onProgress && frameIndex === 0) {
          // Only use stderr-based progress if pipe-based counting hasn't started
          const currentFrame = parseInt(frameMatch[1], 10);
          const progress = totalFrames > 0 ? currentFrame / totalFrames : 0;
          onProgress({
            phase: 'decode',
            currentFrame,
            totalFrames,
            progress: Math.min(progress, 1),
          });
        }
      });

      proc.on('close', (code) => {
        // Save the last frame (still in buffer after the last PNG signature)
        if (lastSigPos >= 0 && frameBuffer.length > lastSigPos) {
          const pngData = frameBuffer.slice(lastSigPos);
          if (pngData.length > 8) { // At least a PNG signature worth of data
            const framePath = path.join(outputDir, String(frameIndex).padStart(8, '0') + '.png');
            try {
              fs.writeFileSync(framePath, pngData);
              frameIndex++;
            } catch (_) { /* ignore write error for last frame */ }
          }
        }

        if (code === 0 || frameIndex > 0) {
          resolve({ outputDir, totalFrames: frameIndex });
        } else {
          // Build a meaningful error message
          const stderr = stderrData.trim();
          let detail = '';
          if (stderr.length > 0) {
            const lines = stderr.split('\n').filter(l => l.trim());
            detail = lines.slice(-3).join(' | ');
          }
          const msg = detail
            ? `FFmpeg decode failed (exit ${code}): ${detail.slice(0, 400)}`
            : `FFmpeg decode failed (exit ${code}): 无错误输出。可能原因：输入文件不存在、视频编码不支持、或 CUDA 硬件加速不可用。`;
          reject(new Error(msg));
        }
      });

      proc.on('error', (err) => {
        reject(new Error(`Failed to start FFmpeg: ${err.message}`));
      });
    });
  }

  /**
   * Encode frames to final video using NVENC.
   * Optionally calls onSpawn(proc) right after the child process is created.
   */
  encodeFrames(framesDir, outputPath, opts, totalFrames, onProgress, onSpawn) {
    return new Promise((resolve, reject) => {
      const args = this.buildEncodeArgs(framesDir, outputPath, opts);

      const proc = spawn(this.ffmpegPath, args);
      let stderrData = '';

      if (typeof onSpawn === 'function') {
        try { onSpawn(proc); } catch (_) { /* ignore hook errors */ }
      }

      proc.stderr.on('data', (data) => {
        const text = data.toString();
        stderrData += text;

        const frameMatch = text.match(/frame=\s*(\d+)/);
        if (frameMatch && onProgress) {
          const currentFrame = parseInt(frameMatch[1], 10);
          const progress = totalFrames > 0 ? currentFrame / totalFrames : 0;
          onProgress({
            phase: 'encode',
            currentFrame,
            totalFrames,
            progress: Math.min(progress, 1),
          });
        }
      });

      proc.on('close', (code) => {
        if (code === 0) {
          resolve({ outputPath });
        } else {
          reject(new Error(`FFmpeg encode failed with code ${code}: ${stderrData.slice(-500)}`));
        }
      });

      proc.on('error', (err) => {
        reject(new Error(`Failed to start FFmpeg: ${err.message}`));
      });
    });
  }

  /**
   * Copy audio from source video to output video.
   * When options.srtPath is provided and the file exists, subtitles are
   * burned into the video using the FFmpeg `subtitles` filter (hard-subs).
   *
   * @param {string}  sourcePath  - Original video (for audio extraction)
   * @param {string}  videoPath   - Processed video (no audio)
   * @param {string}  outputPath  - Final output path
   * @param {object}  [options]   - { srtPath?: string, subtitleStyle?: string }
   * @param {function} [onSpawn]  - Called with child process right after spawn
   */
  muxAudio(sourcePath, videoPath, outputPath, options = null, onSpawn = null) {
    const srtPath = (options && options.srtPath) || null;
    const hasSubtitles = srtPath && fs.existsSync(srtPath);
    // Caller (taskQueue) builds the libass style string scaled to the video
    // resolution via subtitleService.buildSubtitleStyle. Fall back to a sane
    // 1080p default if not provided.
    const subtitleStyle = (options && options.subtitleStyle) ||
      'FontSize=16,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Shadow=1,MarginV=22,Alignment=2';

    let args;
    if (hasSubtitles) {
      // Burn subtitles + mux audio in one FFmpeg pass.
      // Escape backslashes in SRT path for the subtitles filter on Windows.
      const escapedSrt = srtPath.replace(/\\/g, '/').replace(/:/g, '\\:');
      args = [
        '-hide_banner', '-loglevel', 'info',
        '-i', videoPath,             // 0: processed video (no audio)
        '-i', sourcePath,            // 1: original video (has audio)
        '-vf', `subtitles='${escapedSrt}':force_style='${subtitleStyle}'`,
        '-map', '0:v',
        '-map', '1:a?',
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-y', outputPath,
      ];
    } else {
      // Normal mux: copy video stream + add audio
      args = [
        '-hide_banner',
        '-loglevel', 'error',
        '-i', videoPath,
        '-i', sourcePath,
        '-map', '0:v',
        '-map', '1:a?',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-y', outputPath,
      ];
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(this.ffmpegPath, args);
      let stderrData = '';

      if (typeof onSpawn === 'function') {
        try { onSpawn(proc); } catch (_) { /* ignore hook errors */ }
      }

      proc.stderr.on('data', (data) => {
        stderrData += data.toString();
      });

      proc.on('close', (code) => {
        if (code === 0) {
          resolve({ outputPath });
        } else {
          reject(new Error(`Audio mux failed: ${stderrData.slice(-300)}`));
        }
      });

      proc.on('error', (err) => {
        reject(new Error(`Failed to start FFmpeg mux: ${err.message}`));
      });
    });
  }

  /**
   * Re-encode a whole video file in place (NVENC), applying a new bitrate
   * and/or HDR colour metadata. Used by the bitrate/HDR presets when no
   * frame-level processing (upscale / interpolate) is needed.
   *
   * Audio is copied from the source and re-encoded to AAC so the output is
   * self-contained in a single pass.
   *
   * @param {string} sourcePath  - Original video (video + audio)
   * @param {string} outputPath  - Final output path
   * @param {object} opts        - { width, height, fps, bitrate, codec, hdr }
   * @param {function} [onProgress] - Progress callback ({ progress: 0-1 })
   * @param {function} [onSpawn]    - Called with child process right after spawn
   */
  reencode(sourcePath, outputPath, opts = {}, onProgress = null, onSpawn = null) {
    const args = this.buildReencodeArgs(sourcePath, outputPath, opts);

    return new Promise((resolve, reject) => {
      const proc = spawn(this.ffmpegPath, args);
      let stderrData = '';

      if (typeof onSpawn === 'function') {
        try { onSpawn(proc); } catch (_) { /* ignore hook errors */ }
      }

      proc.stderr.on('data', (data) => {
        const text = data.toString();
        stderrData += text;

        // Parse total duration once so we can report 0-1 progress.
        if (!this._reencodeDurationMs) {
          const durMatch = stderrData.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
          if (durMatch) {
            this._reencodeDurationMs =
              (Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])) * 1000;
          }
        }
        const timeMatch = text.match(/time=\s*(\d+):(\d+):(\d+\.\d+)/);
        if (timeMatch && onProgress && this._reencodeDurationMs > 0) {
          const curMs =
            (Number(timeMatch[1]) * 3600 + Number(timeMatch[2]) * 60 + Number(timeMatch[3])) * 1000;
          onProgress({
            phase: 'encode',
            progress: Math.min(curMs / this._reencodeDurationMs, 1),
          });
        }
      });

      proc.on('close', (code) => {
        this._reencodeDurationMs = 0;
        if (code === 0) {
          resolve({ outputPath });
        } else {
          reject(new Error(`FFmpeg reencode failed with code ${code}: ${stderrData.slice(-500)}`));
        }
      });

      proc.on('error', (err) => {
        this._reencodeDurationMs = 0;
        reject(new Error(`Failed to start FFmpeg reencode: ${err.message}`));
      });
    });
  }

  /**
   * Build FFmpeg args for a whole-file NVENC re-encode.
   * Mirrors the bitrate / HDR portion of buildEncodeArgs but takes a video
   * file as input (with audio) instead of a frame sequence directory.
   */
  buildReencodeArgs(sourcePath, outputPath, opts = {}) {
    const {
      width = 0,
      height = 0,
      bitrate = null,
      codec = 'h264',
      hdr = false,
    } = opts;

    const encoder = codec === 'hevc' ? 'hevc_nvenc' : 'h264_nvenc';

    const args = [
      '-hide_banner',
      '-loglevel', 'info',
      '-i', sourcePath,
      '-map', '0:v:0',
      '-map', '0:a?',
      '-c:v', encoder,
      '-pix_fmt', hdr ? 'p010le' : 'yuv420p',
    ];

    // Bitrate. When caller passes an explicit bitrate (kbps) we use two-pass
    // VBR caps; otherwise fall back to constant-quality (-cq) which is a
    // sensible default for "re-encode at a comparable quality" tasks.
    if (bitrate) {
      args.push('-b:v', `${bitrate}k`);
      args.push('-maxrate', `${Math.round(bitrate * 1.2)}k`);
      args.push('-bufsize', `${Math.round(bitrate * 2)}k`);
    } else {
      args.push('-cq', '20');
      args.push('-preset', 'p4');
    }

    if (hdr) {
      args.push('-color_primaries', 'bt2020');
      args.push('-color_trc', 'smpte2084');
      args.push('-colorspace', 'bt2020nc');
    }

    args.push('-c:a', 'aac', '-b:a', '192k', '-y', outputPath);
    // width/height are informational for callers; no forced scale here so
    // HDR/bitrate presets preserve the source resolution exactly.
    void width;
    void height;
    return args;
  }
}

module.exports = FFmpegService;
