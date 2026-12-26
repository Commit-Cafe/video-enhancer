const { EventEmitter } = require('events');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { resolveParams } = require('./presets');
const { buildSubtitleStyle } = require('./subtitleService');
const { checkDriveSpace, estimateTempBytes } = require('./diskSpace');

// Chinese labels for the user-facing error translator.
const PHASE_LABEL = {
  decode: '解码',
  upscale: '超分',
  interpolate: '插帧',
  subtitle: '字幕',
  encode: '编码',
  mux: '合成音轨',
};

// Compact byte formatter for disk-full messages (kept local to avoid a
// circular require on diskSpace.js, which already exports formatBytes).
function formatBytesLocal(b) {
  if (!Number.isFinite(b) || b <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

/**
 * Task Queue for batch video processing.
 *
 * Processing pipeline per task:
 *   1. Extract frames from video (FFmpeg NVDEC)
 *   2. Upscale frames (Real-ESRGAN)
 *   3. Interpolate frames (RIFE)
 *   4. Encode to video (FFmpeg NVENC)
 *   5. Mux audio from original
 *
 * Tasks run sequentially to maximize GPU utilization on RTX 4060.
 */
class TaskQueue extends EventEmitter {
  constructor(services) {
    super();
    this.ffmpegService = services.ffmpegService;
    this.realEsrganService = services.realEsrganService;
    this.rifeService = services.rifeService;
    this.subtitleService = services.subtitleService;
    this.timeEstimator = services.timeEstimator;

    this.tasks = new Map();
    this.currentTask = null;
    this.isRunning = false;
    this.aborted = false;
    this.paused = false;
    this._resumeResolve = null;
  }

  /**
   * Start processing a batch of tasks.
   * Each task: { id, filePath, fileName, width, height, fps, duration,
   *             qualityPreset, frameRatePreset, outputDir }
   */
  startBatch(taskDefs) {
    // 并发保护：如果上一轮批处理仍在运行，拒绝调用
    if (this.isRunning) {
      return false;
    }

    this.aborted = false;
    this.paused = false;
    if (this._resumeResolve) { this._resumeResolve(); this._resumeResolve = null; }
    this.tasks.clear();

    for (const def of taskDefs) {
      const task = {
        id: def.id || ('task-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)),
        ...def,
        status: 'queued',       // queued | processing | complete | error | cancelled
        phase: '',               // decode | upscale | interpolate | encode | mux
        progress: 0,
        startTime: null,
        endTime: null,
        error: null,
        outputPath: null,
        childProcess: null,
      };
      this.tasks.set(task.id, task);
    }

    this.isRunning = true;
    this._processNext();
    return true;
  }

  async _processNext() {
    while (!this.aborted) {
      // Wait while paused
      while (this.paused && !this.aborted) {
        await new Promise((resolve) => { this._resumeResolve = resolve; });
      }
      if (this.aborted) break;

      // Find next queued task
      let nextTask = null;
      for (const [, task] of this.tasks) {
        if (task.status === 'queued') {
          nextTask = task;
          break;
        }
      }

      if (!nextTask) break;

      this.currentTask = nextTask;
      await this._processTask(nextTask);
      this.currentTask = null;
    }

    // All tasks done or batch aborted
    this.isRunning = false;
    const results = this._getResults();
    this.emit('batchComplete', {
      totalTasks: results.length,
      completed: results.filter((r) => r.status === 'complete').length,
      errors: results.filter((r) => r.status === 'error').length,
      cancelled: results.filter((r) => r.status === 'cancelled').length,
      results,
    });
  }

  async _processTask(task) {
    task.status = 'processing';
    task.startTime = Date.now();

    // Generate a short ASCII-only temp directory name using MD5 hash.
    // Previous approach (sanitize the video path) produced directory names
    // containing Chinese characters and ".mp4" which broke FFmpeg on Windows.
    const hash = crypto.createHash('md5').update(task.id).digest('hex').slice(0, 12);
    const safeId = 'task_' + hash;

    // Put temp files on the SAME drive as the source video to avoid filling C: drive.
    // A 10-min 1080p video can produce 20+ GB of PNG frames during processing.
    const videoDrive = path.parse(task.filePath).root; // e.g. "E:\"
    const tempRoot = path.join(videoDrive, 'video-enhancer-temp');
    const tempBase = path.join(tempRoot, safeId);
    const framesDir = path.join(tempBase, 'frames');
    const upscaledDir = path.join(tempBase, 'upscaled');
    const interpolatedDir = path.join(tempBase, 'interpolated');

    // Polling-based progress timer — counts output files when stderr parsing fails
    let progressTimer = null;

    const startProgressPolling = (watchDir, totalExpected, progressBase, progressSpan) => {
      this._stopProgressPolling(progressTimer);
      progressTimer = setInterval(() => {
        try {
          let fileCount = 0;
          const parentDir = path.dirname(watchDir);
          const baseName = path.basename(watchDir);
          if (fs.existsSync(parentDir)) {
            for (const entry of fs.readdirSync(parentDir)) {
              if (entry === baseName || entry.startsWith(baseName + '_pass')) {
                try {
                  const subPath = path.join(parentDir, entry);
                  const files = fs.readdirSync(subPath).filter(f => {
                    const lower = f.toLowerCase();
                    return lower.endsWith('.png') || lower.endsWith('.jpg');
                  });
                  fileCount += files.length;
                } catch (_) {}
              }
            }
          }
          const ratio = totalExpected > 0 ? Math.min(fileCount / totalExpected, 1) : 0;
          const newProgress = progressBase + ratio * progressSpan;
          if (newProgress > task.progress) {
            task.progress = newProgress;
            this._emitTaskUpdate(task);
          }
        } catch (_) {}
      }, 2000);
    };

    try {
      // Calculate derived parameters
      const { sourceWidth, sourceHeight, sourceFps, sourceDuration,
              qualityPreset, frameRatePreset } = resolveParams(task);

      const totalSourceFrames = Math.ceil(sourceFps * sourceDuration);
      const targetFps = frameRatePreset.targetFps;
      const targetWidth = qualityPreset.targetWidth;
      const targetHeight = qualityPreset.targetHeight;
      const scaleFactor = this.realEsrganService.getScaleFactor(
        sourceWidth, sourceHeight, targetWidth, targetHeight
      );

      const needsUpscale = targetWidth > sourceWidth || targetHeight > sourceHeight;
      const needsInterpolate = targetFps > sourceFps;
      const needsSubtitle = !!task.subtitleEnabled;
      const needsFrameProcessing = needsUpscale || needsInterpolate;
      // Bitrate / HDR presets don't change resolution or fps, but they DO
      // require a full NVENC re-encode to take effect. Without this flag the
      // task would fall through both branches and "complete" without ever
      // writing the output file (the original ghost-completion bug).
      const needsReencode =
        !needsFrameProcessing &&
        !needsSubtitle &&
        ((qualityPreset.bitrateMultiplier && qualityPreset.bitrateMultiplier > 1) ||
         qualityPreset.hdr === true);

      // Output file naming
      const outputFileName = this._generateOutputName(task.fileName, qualityPreset, frameRatePreset);
      const ext = path.extname(outputFileName);
      const base = path.basename(outputFileName, ext);
      const finalOutputPath = path.join(task.outputDir, outputFileName);

      // Dynamic progress boundaries
      const bounds = this._calculateProgressBounds(needsUpscale, needsInterpolate, needsSubtitle, needsFrameProcessing, needsReencode);

      let srtPath = null;

      // =====================================================
      //  BRANCH A: Frame processing pipeline (decode → upscale → interpolate → subtitle → encode → mux)
      // =====================================================
      if (needsFrameProcessing) {
        // Ensure temp directories
        for (const d of [framesDir, upscaledDir, interpolatedDir]) {
          if (!fs.existsSync(d)) {
            fs.mkdirSync(d, { recursive: true });
          }
        }

        // --- Phase 1: Extract frames ---
        // Disk guard: decode writes one PNG per source frame to the temp
        // drive. Abort early if that drive is already critically low.
        await this._checkDiskBeforePhase(
          task, tempBase, 'decode',
          estimateTempBytes({
            sourceWidth, sourceHeight, sourceFps, sourceDuration,
            targetWidth: sourceWidth, targetHeight: sourceHeight, targetFps: sourceFps,
          })
        );
        task.phase = 'decode';
        task.progress = bounds.decode.start;
        this._emitTaskUpdate(task);
        startProgressPolling(framesDir, totalSourceFrames, bounds.decode.start, bounds.decode.span);

        await this.ffmpegService.extractFrames(
          task.filePath,
          framesDir,
          totalSourceFrames,
          (progress) => {
            const newP = bounds.decode.start + progress.progress * bounds.decode.span;
            if (newP > task.progress) {
              task.progress = newP;
              this._emitTaskUpdate(task);
            }
          },
          (proc) => { task.childProcess = proc; }
        );
        task.childProcess = null;

        if (task.status === 'cancelled') { this._stopProgressPolling(progressTimer); return; }

        // --- Phase 2: Upscale (Real-ESRGAN) ---
        let finalUpscaleDir = framesDir;

        if (needsUpscale) {
          task.phase = 'upscale';
          task.progress = bounds.upscale.start;
          this._emitTaskUpdate(task);
          startProgressPolling(upscaledDir, totalSourceFrames, bounds.upscale.start, bounds.upscale.span);

          await this.realEsrganService.processFrames(
            framesDir,
            upscaledDir,
            {
              scaleFactor,
              totalFrames: totalSourceFrames,
              gpuId: 0,
              tileSize: this._getOptimalTileSize(targetWidth),
            },
            (progress) => {
              const newP = bounds.upscale.start + progress.progress * bounds.upscale.span;
              if (newP > task.progress) {
                task.progress = newP;
                this._emitTaskUpdate(task);
              }
            },
            (proc) => { task.childProcess = proc; }
          );
          task.childProcess = null;
          finalUpscaleDir = upscaledDir;

          if (task.status === 'cancelled') { this._stopProgressPolling(progressTimer); return; }

          // Source frames have been consumed by the upscaler; free the disk
          // before interpolation/encode rather than holding both sets.
          this._cleanupStageDir(framesDir);
        }

        // --- Phase 3: Frame interpolation (RIFE) ---
        let finalFramesDir = finalUpscaleDir;
        if (needsInterpolate) {
          task.phase = 'interpolate';
          task.progress = bounds.interpolate.start;
          this._emitTaskUpdate(task);

          const rifePasses = this.rifeService.getPassCount(sourceFps, targetFps);
          const totalInterpolatedFrames = totalSourceFrames * Math.pow(2, rifePasses);
          startProgressPolling(interpolatedDir, totalInterpolatedFrames, bounds.interpolate.start, bounds.interpolate.span);

          // RIFE operates on the already-upscaled frames, so the resolution it
          // sees is the upscale output (sourceHeight * scaleFactor), not the
          // original. Forwarded so RIFE can enable UHD mode for 4K content.
          const rifeInputHeight = needsUpscale
            ? sourceHeight * scaleFactor
            : sourceHeight;

          const rifeResult = await this.rifeService.processMultiPass(
            finalUpscaleDir,
            interpolatedDir,
            sourceFps,
            targetFps,
            { gpuId: 0, sourceHeight: rifeInputHeight },
            (progress) => {
              const newP = bounds.interpolate.start + progress.progress * bounds.interpolate.span;
              if (newP > task.progress) {
                task.progress = newP;
                this._emitTaskUpdate(task);
              }
            },
            (proc) => { task.childProcess = proc; }
          );
          finalFramesDir = rifeResult.outputDir;

          if (task.status === 'cancelled') { this._stopProgressPolling(progressTimer); return; }

          // Upscaled frames have been consumed by the interpolator.
          this._cleanupStageDir(upscaledDir);
        }

        // --- Phase 4: Subtitle generation (ASR → SRT → translate to Chinese) ---
        // This is an independent step after frame processing, as the user
        // requested it to be the "third step" of the workflow.
        if (needsSubtitle) {
          this._stopProgressPolling(progressTimer);
          task.phase = 'subtitle';
          task.progress = bounds.subtitle.start;
          this._emitTaskUpdate(task);

          if (!fs.existsSync(tempBase)) {
            fs.mkdirSync(tempBase, { recursive: true });
          }
          // ASR produces the source-language SRT (e.g. Japanese);
          // translateSRT then converts it to Chinese. The burn step uses
          // the final translated file.
          const rawSrtPath = path.join(tempBase, 'subtitles_raw.srt');
          srtPath = path.join(tempBase, 'subtitles.srt');

          // ASR: maps its 0-1 progress onto the first 60% of the subtitle span
          await this.subtitleService.generateSubtitles(
            task.filePath,
            rawSrtPath,
            {
              language: 'auto',
              onProgress: (p) => {
                const subProgress = (p.progress !== undefined && p.progress !== null) ? p.progress : 0;
                const newP = bounds.subtitle.start + subProgress * 0.6 * bounds.subtitle.span;
                if (newP > task.progress) {
                  task.progress = newP;
                  this._emitTaskUpdate(task);
                }
              },
            }
          );

          if (task.status === 'cancelled') { return; }

          // Translate source-language SRT → Chinese (ja/en → zh).
          // If translation is unavailable (script missing), fall back to
          // the raw SRT so the task still completes with subtitles, just
          // not translated. This is best-effort, never fatal.
          try {
            await this.subtitleService.translateSRT(
              rawSrtPath,
              srtPath,
              {
                onProgress: (p) => {
                  const trProgress = (p.progress !== undefined && p.progress !== null) ? p.progress : 0;
                  const newP = bounds.subtitle.start + (0.6 + trProgress * 0.4) * bounds.subtitle.span;
                  if (newP > task.progress) {
                    task.progress = newP;
                    this._emitTaskUpdate(task);
                  }
                },
              }
            );
          } catch (trErr) {
            // Translation failed — copy the raw SRT so burn-in still works.
            try { fs.copyFileSync(rawSrtPath, srtPath); } catch (_) {}
          }

          if (task.status === 'cancelled') { return; }
        }

        // --- Phase 5: Encode (NVENC) ---
        // Disk guard: encode reads interpolated/upscaled frames and writes
        // the raw output video to the temp drive.
        await this._checkDiskBeforePhase(
          task, tempBase, 'encode',
          estimateTempBytes({
            sourceWidth: targetWidth, sourceHeight: targetHeight,
            sourceFps: targetFps, sourceDuration,
            targetWidth, targetHeight, targetFps,
          })
        );
        task.phase = 'encode';
        task.progress = bounds.encode.start;
        this._emitTaskUpdate(task);

        const rawOutputPath = path.join(tempBase, base + '_raw' + ext);
        const bitrate = this._calculateBitrate(targetWidth, targetHeight, targetFps, qualityPreset);
        const totalOutputFrames = Math.ceil(targetFps * sourceDuration);

        const upscaleWidth = needsUpscale ? sourceWidth * scaleFactor : sourceWidth;
        const upscaleHeight = needsUpscale ? sourceHeight * scaleFactor : sourceHeight;

        await this.ffmpegService.encodeFrames(
          finalFramesDir,
          rawOutputPath,
          {
            width: upscaleWidth,
            height: upscaleHeight,
            scaleWidth: targetWidth,
            scaleHeight: targetHeight,
            fps: targetFps,
            bitrate,
            codec: 'h264',
            hdr: qualityPreset.hdr || false,
          },
          totalOutputFrames,
          (progress) => {
            const newP = bounds.encode.start + progress.progress * bounds.encode.span;
            if (newP > task.progress) {
              task.progress = newP;
              this._emitTaskUpdate(task);
            }
          },
          (proc) => { task.childProcess = proc; }
        );
        task.childProcess = null;

        if (task.status === 'cancelled') { this._stopProgressPolling(progressTimer); return; }

        // Encoded video is now in rawOutputPath; the (large) frame tree is
        // no longer needed.
        this._cleanupStageDir(finalFramesDir);

        // --- Phase 6: Mux audio (with optional subtitle burn-in) ---
        this._stopProgressPolling(progressTimer);
        task.phase = 'mux';
        task.progress = bounds.mux.start;
        this._emitTaskUpdate(task);

        await this.ffmpegService.muxAudio(
          task.filePath, rawOutputPath, finalOutputPath,
          { srtPath, subtitleStyle: buildSubtitleStyle(sourceHeight) },
          (proc) => { task.childProcess = proc; }
        );
        task.childProcess = null;

        // Mux is the last consumer of rawOutputPath.
        this._cleanupStageDir(rawOutputPath);

      // =====================================================
      //  BRANCH B: Subtitle-only pipeline (no frame processing)
      //  Generate SRT from original video audio, then burn
      //  subtitles directly into the original video.
      // =====================================================
      } else if (needsSubtitle) {
        if (!fs.existsSync(tempBase)) {
          fs.mkdirSync(tempBase, { recursive: true });
        }

        // --- Phase: Subtitle generation (ASR → SRT → translate to Chinese) ---
        task.phase = 'subtitle';
        task.progress = bounds.subtitle.start;
        this._emitTaskUpdate(task);

        // ASR → source-language SRT; translateSRT → Chinese SRT.
        const rawSrtPathB = path.join(tempBase, 'subtitles_raw.srt');
        srtPath = path.join(tempBase, 'subtitles.srt');

        await this.subtitleService.generateSubtitles(
          task.filePath,
          rawSrtPathB,
          {
            language: 'auto',
            onProgress: (p) => {
              const subProgress = (p.progress !== undefined && p.progress !== null) ? p.progress : 0;
              const newP = bounds.subtitle.start + subProgress * 0.6 * bounds.subtitle.span;
              if (newP > task.progress) {
                task.progress = newP;
                this._emitTaskUpdate(task);
              }
            },
          }
        );

        if (task.status === 'cancelled') { return; }

        // Translate source-language SRT → Chinese. Best-effort: if the
        // translator is unavailable we fall back to the raw SRT so the
        // video still gets (untranslated) subtitles burned in.
        try {
          await this.subtitleService.translateSRT(
            rawSrtPathB,
            srtPath,
            {
              onProgress: (p) => {
                const trProgress = (p.progress !== undefined && p.progress !== null) ? p.progress : 0;
                const newP = bounds.subtitle.start + (0.6 + trProgress * 0.4) * bounds.subtitle.span;
                if (newP > task.progress) {
                  task.progress = newP;
                  this._emitTaskUpdate(task);
                }
              },
            }
          );
        } catch (trErr) {
          try { fs.copyFileSync(rawSrtPathB, srtPath); } catch (_) {}
        }

        if (task.status === 'cancelled') { return; }

        // --- Phase: Burn subtitles into original video ---
        task.phase = 'encode';
        task.progress = bounds.encode.start;
        this._emitTaskUpdate(task);

        await this.subtitleService.burnSubtitles(
          task.filePath,
          srtPath,
          finalOutputPath,
          (proc) => { task.childProcess = proc; },
          { height: sourceHeight }
        );
        task.childProcess = null;

        if (task.status === 'cancelled') { return; }
      }

      // =====================================================
      //  BRANCH C: Re-encode only (bitrate / HDR presets, no frame
      //  processing, no subtitle). Transcodes the original video with
      //  NVENC applying the new bitrate / HDR metadata in a single pass.
      //  Without this branch the bitrate/HDR presets would "complete"
      //  without ever writing the output file.
      // =====================================================
      else if (needsReencode) {
        // --- Phase: NVENC re-encode ---
        task.phase = 'encode';
        task.progress = bounds.encode.start;
        this._emitTaskUpdate(task);

        // Ensure tempBase exists (output goes directly to finalOutputPath,
        // but tempBase is cleaned up on completion like the other branches).
        if (!fs.existsSync(tempBase)) {
          fs.mkdirSync(tempBase, { recursive: true });
        }

        const bitrate = this._calculateBitrate(
          sourceWidth, sourceHeight, sourceFps, qualityPreset
        );

        await this.ffmpegService.reencode(
          task.filePath,
          finalOutputPath,
          {
            width: sourceWidth,
            height: sourceHeight,
            fps: sourceFps,
            bitrate,
            codec: 'h264',
            hdr: qualityPreset.hdr || false,
          },
          (progress) => {
            const newP = bounds.encode.start + progress.progress * bounds.encode.span;
            if (newP > task.progress) {
              task.progress = newP;
              this._emitTaskUpdate(task);
            }
          },
          (proc) => { task.childProcess = proc; }
        );
        task.childProcess = null;

        if (task.status === 'cancelled') { return; }
      }

      // --- Complete ---
      task.status = 'complete';
      task.progress = 1;
      task.outputPath = finalOutputPath;
      task.endTime = Date.now();
      this._emitTaskUpdate(task);
      this.emit('complete', {
        taskId: task.id,
        outputPath: finalOutputPath,
        elapsed: task.startTime ? (task.endTime - task.startTime) / 1000 : 0,
      });

      // Cleanup temp (fire-and-forget)
      this._cleanupTemp(tempBase);

    } catch (err) {
      this._stopProgressPolling(progressTimer);
      task.status = 'error';
      task.error = this._humanizeError(err, task.phase);
      task.endTime = Date.now();
      this._emitTaskUpdate(task);
      this.emit('error', {
        taskId: task.id,
        error: task.error,
        elapsed: task.startTime ? (task.endTime - task.startTime) / 1000 : 0,
      });

      // Cleanup temp (fire-and-forget)
      this._cleanupTemp(tempBase);
    }
  }

  /**
   * Calculate dynamic progress boundaries so the progress bar fills
   * proportionally regardless of which phases are active.
   *
   * Weights approximate the relative processing time of each phase:
   *   decode=10, upscale=45, interpolate=20, subtitle=10, encode=20, mux=5
   *
   * Skipped phases contribute 0 weight; the remaining phases share
   * the full 0→1 range proportionally, giving smooth linear progress.
   *
   * Returns { phaseName: { start: 0-1, span: 0-1 }, ... } for active phases.
   */
  _calculateProgressBounds(needsUpscale, needsInterpolate, needsSubtitle, needsFrameProcessing, needsReencode) {
    // Subtitle-only pipeline: simpler two-phase bounds
    if (!needsFrameProcessing && needsSubtitle) {
      return {
        subtitle: { start: 0, span: 0.6 },
        encode: { start: 0.6, span: 0.4 },
      };
    }
    // Reencode-only pipeline (bitrate / HDR presets, no frame processing,
    // no subtitle): a single encode phase covers the whole progress bar.
    if (!needsFrameProcessing && needsReencode) {
      return {
        encode: { start: 0, span: 1 },
      };
    }

    const weights = { decode: 10, encode: 20, mux: 5 };
    if (needsUpscale) weights.upscale = 45;
    if (needsInterpolate) weights.interpolate = 20;
    if (needsSubtitle) weights.subtitle = 10;

    const total = Object.values(weights).reduce((s, w) => s + w, 0);

    const bounds = {};
    let cumulative = 0;
    // Phases execute in this order
    for (const name of ['decode', 'upscale', 'interpolate', 'subtitle', 'encode', 'mux']) {
      if (weights[name]) {
        bounds[name] = {
          start: cumulative / total,
          span: weights[name] / total,
        };
        cumulative += weights[name];
      }
    }
    return bounds;
  }

  /**
   * Translate the raw stderr-tail / exit-code error from a child process
   * into a short sentence the user can act on. Falls back to the original
   * message if nothing matches, so unknown failures aren't masked.
   */
  _humanizeError(err, phase) {
    const raw = (err && err.message) || String(err);
    const stage = PHASE_LABEL[phase] || phase || '处理';

    // Vulkan / GPU OOM
    if (/vulkan|out of memory|GPU memory|VRAM/i.test(raw)) {
      return `${stage}失败：显存不足或 Vulkan 驱动异常。请关闭其他 GPU 程序或升级 NVIDIA 驱动。`;
    }
    // FFmpeg NVENC / codec unavailable
    if (/(h264_nvenc|hevc_nvenc|encoder not found|codec not found)/i.test(raw)) {
      return `${stage}失败：FFmpeg 未启用 NVENC。请使用带 --enable-nvenc 的 FFmpeg 6.0+ 版本。`;
    }
    // CUDA / HW accel failure
    if (/cuda|hwaccel|cannot open|no capable|not supported/i.test(raw)) {
      return `${stage}失败：CUDA 硬件加速不可用。请确认已安装 NVIDIA 显卡驱动，或检查视频编码格式是否支持。`;
    }
    // ENOENT: child binary itself is missing.
    // MUST come before the generic "no such file / not found" rule below,
    // because spawn errors look like "spawn realesrgan ENOENT" and contain
    // the substring "enoent" — without this ordering they get mislabelled
    // as "input video file missing".
    if (/ENOENT/.test(raw) || /Failed to start/i.test(raw)) {
      return `${stage}失败：找不到可执行文件。请运行 npm run check-env 检查依赖。`;
    }
    // Input file not found / permission denied
    if (/no such file|not found|enoent/i.test(raw) && !/model/i.test(raw)) {
      return `${stage}失败：找不到输入文件或路径无效。请确认视频文件未被移动或删除。`;
    }
    if (/permission denied|eacces/i.test(raw)) {
      return `${stage}失败：文件访问权限不足。请检查输出目录和临时目录的写入权限。`;
    }
    // Real-ESRGAN / RIFE model missing
    if (/model/i.test(raw) && /(missing|not found|invalid|cannot)/i.test(raw)) {
      const tool = phase === 'upscale' ? 'Real-ESRGAN' : phase === 'interpolate' ? 'RIFE' : '处理';
      return `${stage}失败：模型文件缺失或损坏。请重新下载 ${tool} 模型到 resources/bin/models/。`;
    }
    // FFmpeg "Invalid data found" — usually corrupt file or unsupported codec
    if (/invalid data/i.test(raw)) {
      return `${stage}失败：视频数据无效或编码格式不支持。请尝试用其他播放器验证文件是否正常。`;
    }
    // FFmpeg "No such filter" — bad filter name
    if (/no such filter|unknown filter/i.test(raw)) {
      return `${stage}失败：FFmpeg 滤镜不支持。请检查 FFmpeg 版本是否 ≥ 6.0。`;
    }
    // Empty / no error output — give actionable suggestions
    if (/无错误输出/.test(raw) || raw.trim().length === 0) {
      return `${stage}失败：进程异常退出。可能原因：①视频文件不存在或被占用 ②视频编码格式不受支持 ③CUDA 硬件加速不可用。`;
    }
    // Generic fallback: extract last meaningful line, cap at 200 chars
    const lastLine = raw.split('\n').filter(l => l.trim()).pop() || raw;
    const clipped = lastLine.slice(0, 200);
    return `${stage}失败：${clipped}`;
  }

  _stopProgressPolling(timer) {
    if (timer) {
      clearInterval(timer);
    }
  }

  _calculateBitrate(width, height, fps, preset) {
    // Base bitrate calculation: pixels * fps * compression factor
    const pixels = width * height;
    const baseBitrate = (pixels * fps * 0.07) / 1000; // kbps
    return Math.round(baseBitrate * (preset.bitrateMultiplier || 1.0));
  }

  _getOptimalTileSize(width) {
    // Tile size trades VRAM for speed: bigger tiles → fewer tiles → less
    // kernel-launch overhead and better GPU utilization, at the cost of peak
    // memory. Calibrated for RTX 4060 (8GB VRAM) with headroom for the OS /
    // display. tileSize 0 means "auto" (process the whole image as one tile)
    // which is fastest when it fits — used for small source resolutions.
    if (width >= 3840) return 400;  // 4K output: 400px tiles stay within VRAM
    if (width >= 2560) return 512;  // 1440p output
    if (width >= 1920) return 768;  // 1080p output
    return 0;                        // ≤720p: auto (single-tile), fastest
  }

  _generateOutputName(originalName, qualityPreset, frameRatePreset) {
    const ext = path.extname(originalName);
    const base = path.basename(originalName, ext);
    // Include a short hash to avoid collisions when multiple source
    // files share the same base name (e.g. clips from different folders).
    const hash = Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 5);
    return base + '_' + qualityPreset.label + '_' + frameRatePreset.label + '_' + hash + ext;
  }

  _emitTaskUpdate(task) {
    const now = Date.now();
    if (!task._lastEmit) task._lastEmit = 0;
    // Throttle to at most 8 IPC sends per second per task
    if (now - task._lastEmit < 125 && task.progress < 1) return;
    task._lastEmit = now;
    // startTime (ms epoch) is exposed so the renderer can run a local
    // 1-second ticker between server pushes — otherwise the elapsed display
    // freezes during phases that don't emit progress (mux, subtitle burn).
    this.emit('progress', {
      taskId: task.id,
      status: task.status,
      phase: task.phase,
      progress: task.progress,
      startTime: task.startTime || null,
      elapsed: task.startTime ? (now - task.startTime) / 1000 : 0,
    });
  }

  /**
   * Recursively remove the per-task temp directory. Async so we don't
   * block the event loop on large frame trees (a 1h 4K upscale can leave
   * tens of GB of PNGs to delete). Swallowed errors are intentional: a
   * leftover temp dir is harmless, the OS will eventually clear %TEMP%.
   */
  async _cleanupTemp(tempBase) {
    try {
      await fs.promises.rm(tempBase, { recursive: true, force: true });
    } catch (_) { /* already gone or permission denied; ignore */ }
  }

  /**
   * Best-effort, fire-and-forget removal of a single stage's frame
   * directory once it has been consumed by the next stage. Deleting stage
   * outputs incrementally (instead of all at once at task end) keeps the
   * peak disk usage roughly halved for the common upscale→interpolate→encode
   * pipeline. Never awaited so it can't stall the pipeline.
   */
  _cleanupStageDir(dir) {
    if (!dir) return;
    fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Mid-processing disk guard. Called before each disk-heavy phase to catch
   * a drive filling up partway through (a 4K upscale can produce 100+ GB of
   * intermediate frames). If the temp drive is critically low we emit a
   * 'warning' event and throw, which the caller's try/catch turns into a
   * task error via _humanizeError — so the task stops cleanly instead of
   * crashing on a write failure deep in FFmpeg.
   *
   * Best-effort: if the free-space probe itself fails we proceed, since a
   * false-positive block is worse than letting the phase attempt.
   *
   * @param {object} task   - the running task (for the warning payload)
   * @param {string} tempBase - the temp dir whose drive we check
   * @param {string} phase  - label for the about-to-run phase
   * @param {number} neededBytes - conservative estimate this phase will add
   */
  async _checkDiskBeforePhase(task, tempBase, phase, neededBytes) {
    const drive = path.parse(tempBase).root;
    if (!drive) return;
    let check;
    try {
      check = await checkDriveSpace(drive, neededBytes);
    } catch (_) { return; /* probe failed — don't block */ }
    if (check.unknown) return;
    if (!check.ok && check.freeBytes < neededBytes) {
      this.emit('warning', {
        kind: 'disk-space',
        severity: check.fatal ? 'fatal' : 'warn',
        taskId: task.id,
        drive,
        phase,
        message: `磁盘 ${drive} 空间不足，已中止${PHASE_LABEL[phase] || phase}阶段：` +
                 `需要约 ${formatBytesLocal(neededBytes)}，仅剩 ${formatBytesLocal(check.freeBytes)}。` +
                 `请清理该盘空间后重试。`,
        freeBytes: check.freeBytes,
        requiredBytes: neededBytes,
      });
      throw new Error(
        `disk-full on ${drive} before ${phase}: need ${neededBytes}, free ${check.freeBytes}`
      );
    }
  }

  _getResults() {
    return Array.from(this.tasks.values()).map((t) => ({
      id: t.id,
      fileName: t.fileName,
      status: t.status,
      progress: t.progress,
      outputPath: t.outputPath,
      error: t.error,
      elapsed: t.startTime
        ? ((t.endTime || Date.now()) - t.startTime) / 1000
        : 0,
    }));
  }

  cancelTask(taskId) {
    const task = this.tasks.get(taskId);
    if (task && (task.status === 'queued' || task.status === 'processing')) {
      task.status = 'cancelled';
      task.endTime = Date.now();
      this._killChildProcess(task);
      return true;
    }
    return false;
  }

  cancelAll() {
    this.aborted = true;
    this.paused = false;
    if (this._resumeResolve) { this._resumeResolve(); this._resumeResolve = null; }
    for (const [, task] of this.tasks) {
      if (task.status === 'queued' || task.status === 'processing') {
        task.status = 'cancelled';
        task.endTime = Date.now();
        this._killChildProcess(task);
      }
    }
    return true;
  }

  /**
   * Pause the current batch. The active child process is killed (its
   * phase is lost; resume will restart the current task from scratch).
   * Queued tasks remain in the queue.
   */
  pause() {
    if (!this.isRunning || this.paused) return false;
    this.paused = true;
    // Kill the active child so processing actually stops
    if (this.currentTask) {
      const task = this.currentTask;
      this._killChildProcess(task);
      // Mark as paused so the UI can distinguish it from cancelled
      task.status = 'paused';
      this._emitTaskUpdate(task);
    }
    return true;
  }

  /**
   * Resume from a paused state. The task that was interrupted is
   * re-queued so it starts from the beginning of its pipeline.
   */
  resume() {
    if (!this.isRunning || !this.paused) return false;
    this.paused = false;
    // Re-queue the paused task
    if (this.currentTask && this.currentTask.status === 'paused') {
      this.currentTask.status = 'queued';
      this.currentTask.phase = '';
      this.currentTask.startTime = null;
      this.currentTask.endTime = null;
      this.currentTask.error = null;
      // 不重置 progress — 保留暂停时的进度，给用户连续感
      this._emitTaskUpdate(this.currentTask);
    }
    // Wake up the _processNext loop
    if (this._resumeResolve) {
      this._resumeResolve();
      this._resumeResolve = null;
    }
    return true;
  }

  /**
   * Best-effort kill of the child process currently driving a task.
   * On Windows, child_process.kill() invokes TerminateProcess which is fine
   * for the C++ binaries we spawn (FFmpeg, realesrgan-ncnn-vulkan, rife-ncnn-vulkan).
   * Wrapped in try/catch because the proc may have already exited.
   */
  _killChildProcess(task) {
    const proc = task.childProcess;
    if (!proc) return;
    try {
      // Detach listeners so the rejected promise from the killed child
      // does not surface as a stray "FFmpeg ... failed with code ..." error
      // after the user already cancelled.
      if (typeof proc.removeAllListeners === 'function') {
        proc.removeAllListeners('close');
        proc.removeAllListeners('error');
      }
      proc.kill();
    } catch (_) { /* already exited */ }
    task.childProcess = null;
  }
}

module.exports = TaskQueue;
