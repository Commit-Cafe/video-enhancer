/**
 * VideoEnhancer CLI — standalone video processing without Electron UI.
 *
 * Usage:
 *   node cli.js <input-video> <output-dir> [quality-preset] [fps-preset] [--subtitle] [--subtitle-lang <lang>]
 *   node cli.js --subtitle-only <input-video> <output-srt>
 *
 * Examples:
 *   node cli.js "video.mp4" "./output" 720p-to-1080p 24-to-60 --subtitle
 *   node cli.js "video.mp4" "./output" bitrate-50 no-change
 *   node cli.js --subtitle-only "video.mp4" "./output/video.srt"
 *
 * Defaults to 1080p-to-4k and no-change if not specified.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const VideoAnalyzer = require('./electron/services/videoAnalyzer');
const FFmpegService = require('./electron/services/ffmpeg');
const RealEsrganService = require('./electron/services/realEsrgan');
const RifeService = require('./electron/services/rife');
const TimeEstimator = require('./electron/services/timeEstimator');
const SubtitleService = require('./electron/services/subtitleService');
const { resolveParams } = require('./electron/services/presets');

async function main() {
  const args = process.argv.slice(2);

  // ── subtitle-only mode ──
  if (args[0] === '--subtitle-only') {
    const transIdx = args.indexOf('--translate');
    const doTrans = transIdx >= 0;
    const cleanArgs = args.filter((a, i) => i !== transIdx);
    if (cleanArgs.length < 3) {
      console.error('用法: node cli.js --subtitle-only <输入视频> <输出字幕.srt> [语言] [--translate]');
      console.error('语言: zh, ja, ko, en, auto (默认 auto)');
      console.error('--translate  翻译为中文');
      process.exit(1);
    }
    await subtitleOnly(cleanArgs[1], cleanArgs[2], cleanArgs[3] || 'auto', doTrans);
    return;
  }

  // Parse optional flags
  const flagIndices = {
    subtitle: args.indexOf('--subtitle'),
    subLang: args.indexOf('--subtitle-lang'),
    translate: args.indexOf('--translate'),
  };
  const positionalArgs = args.filter((a, i) => !Object.values(flagIndices).includes(i));
  const doSubtitle = flagIndices.subtitle >= 0;
  const doTranslate = flagIndices.translate >= 0;
  const subtitleLang = flagIndices.subLang >= 0 ? args[flagIndices.subLang + 1] || 'auto' : 'auto';

  if (positionalArgs.length < 2) {
    console.error('用法: node cli.js <输入视频> <输出目录> [画质预设] [帧率预设] [--subtitle] [--subtitle-lang <语言>] [--translate]');
    console.error('');
    console.error('画质预设 (默认 1080p-to-4k):');
    console.error('  1080p-to-4k, 1080p-to-1440p, 720p-to-1080p,');
    console.error('  bitrate-30, bitrate-50, bitrate-100, hdr');
    console.error('');
    console.error('帧率预设 (默认 no-change):');
    console.error('  30-to-60, 24-to-60, 30-to-120, 24-to-48, no-change');
    console.error('');
    console.error('字幕选项:');
    console.error('  --subtitle              生成字幕 (SRT 格式)');
    console.error('  --subtitle-lang <语言>  字幕语言: zh, ja, ko, en, auto (默认 auto)');
    console.error('  --translate             翻译为中文 (ja→en→zh / en→zh)');
    console.error('  --subtitle-only         仅提取字幕，不处理视频');
    process.exit(1);
  }

  const inputPath = path.resolve(positionalArgs[0]);
  const outputDir = path.resolve(positionalArgs[1]);
  const qualityPresetId = positionalArgs[2] || '1080p-to-4k';
  const frameRatePresetId = positionalArgs[3] || 'no-change';

  // Validate input
  if (!fs.existsSync(inputPath)) {
    console.error('输入文件不存在:', inputPath);
    process.exit(1);
  }

  // Ensure output directory exists
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  console.log('='.repeat(60));
  console.log('  VideoEnhancer CLI');
  console.log('='.repeat(60));
  console.log(`  输入: ${inputPath}`);
  console.log(`  输出: ${outputDir}`);
  console.log(`  画质预设: ${qualityPresetId}`);
  console.log(`  帧率预设: ${frameRatePresetId}`);
  console.log('='.repeat(60));

  // Initialize services
  const analyzer = new VideoAnalyzer();
  const ffmpeg = new FFmpegService();
  const realEsrgan = new RealEsrganService();
  const rife = new RifeService();
  const estimator = new TimeEstimator();

  // Check environment
  console.log('\n--- 环境检查 ---');
  let envOk = true;

  try {
    const ff = await ffmpeg.checkAvailable();
    console.log(`  FFmpeg: ${ff.available ? `OK (${ff.version})` : 'MISSING'}`);
    if (!ff.available) envOk = false;
  } catch (e) {
    console.error(`  FFmpeg: ERROR - ${e.message}`);
    envOk = false;
  }

  try {
    const r = await realEsrgan.checkAvailable();
    console.log(`  Real-ESRGAN: ${r ? 'OK' : 'MISSING'}`);
    if (!r) envOk = false;
  } catch (e) {
    console.error(`  Real-ESRGAN: ERROR - ${e.message}`);
    envOk = false;
  }

  try {
    const r = await rife.checkAvailable();
    console.log(`  RIFE: ${r ? 'OK' : 'MISSING'}`);
    if (!r) envOk = false;
  } catch (e) {
    console.error(`  RIFE: ERROR - ${e.message}`);
    envOk = false;
  }

  if (!envOk) {
    console.error('\n环境检查失败，请运行 npm run check-env 排查');
    process.exit(1);
  }

  // Analyze video
  console.log('\n--- 分析视频 ---');
  const videoInfo = await analyzer.analyze(inputPath);
  if (!videoInfo.isValid) {
    console.error('视频分析失败:', videoInfo.errors.join('; '));
    process.exit(1);
  }
  console.log(`  分辨率: ${videoInfo.width}x${videoInfo.height}`);
  console.log(`  帧率: ${videoInfo.fps} fps`);
  console.log(`  时长: ${videoInfo.durationFormatted}`);
  console.log(`  编码: ${videoInfo.codec}`);
  console.log(`  大小: ${(videoInfo.fileSize / 1024 / 1024).toFixed(1)} MB`);

  // Resolve params
  const task = {
    width: videoInfo.width,
    height: videoInfo.height,
    fps: videoInfo.fps,
    duration: videoInfo.duration,
    qualityPreset: qualityPresetId,
    frameRatePreset: frameRatePresetId,
  };

  const params = resolveParams(task);
  const { sourceWidth, sourceHeight, sourceFps, sourceDuration,
          qualityPreset, frameRatePreset,
          targetWidth, targetHeight, targetFps } = params;

  console.log('\n--- 处理参数 ---');
  console.log(`  目标分辨率: ${targetWidth}x${targetHeight}`);
  console.log(`  目标帧率: ${targetFps} fps`);
  console.log(`  超分: ${targetWidth > sourceWidth || targetHeight > sourceHeight ? '是' : '否 (码率/HDR 模式)'}`);
  console.log(`  插帧: ${targetFps > sourceFps ? '是' : '否'}`);
  if (qualityPreset.hdr) console.log('  HDR: 是');

  // Estimate time
  console.log('\n--- 预估时间 ---');
  const estimate = estimator.estimateTask({
    ...task,
    id: 'cli-task',
  });
  const totalMin = Math.floor(estimate.totalSeconds / 60);
  const totalSec = Math.round(estimate.totalSeconds % 60);
  console.log(`  预估总时长: ${totalMin}分${totalSec}秒`);
  console.log(`  解码: ${estimate.breakdown.decode}s`);
  console.log(`  超分: ${estimate.breakdown.upscale}s`);
  console.log(`  插帧: ${estimate.breakdown.interpolate}s`);
  console.log(`  编码: ${estimate.breakdown.encode}s`);
  console.log(`  合成: ${estimate.breakdown.mux}s`);

  // Prepare temp dirs
  const safeName = path.basename(inputPath, path.extname(inputPath)).replace(/[<>:"/\\|?*]/g, '_');
  const tempBase = path.join('E:', '.temp-video-enhancer', safeName);
  const framesDir = path.join(tempBase, 'frames');
  const upscaledDir = path.join(tempBase, 'upscaled');
  const interpolatedDir = path.join(tempBase, 'interpolated');

  const totalSourceFrames = Math.ceil(sourceFps * sourceDuration);
  const needsUpscale = targetWidth > sourceWidth || targetHeight > sourceHeight;
  const needsInterpolate = targetFps > sourceFps;
  const scaleFactor = realEsrgan.getScaleFactor(sourceWidth, sourceHeight, targetWidth, targetHeight);

  // Actual frame dimensions after upscale (Real-ESRGAN does integer scaling)
  const upscaledWidth = sourceWidth * scaleFactor;
  const upscaledHeight = sourceHeight * scaleFactor;

  // RIFE: single 2x pass is sufficient; FFmpeg fps filter handles final rate
  const rifeOutputFps = needsInterpolate ? sourceFps * 2 : sourceFps;

  const startTime = Date.now();

  try {
    // Create temp dirs (inside try so they get cleaned up on failure)
    for (const d of [framesDir, upscaledDir, interpolatedDir]) {
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    }

    // Phase 1: Decode
    console.log('\n--- 阶段 1/5: 解码视频帧 ---');
    process.stdout.write(`  提取 ${totalSourceFrames} 帧... `);
    await ffmpeg.extractFrames(inputPath, framesDir, totalSourceFrames, (p) => {
      process.stdout.write(`\r  提取帧: ${Math.round(p.progress * 100)}%`);
    });
    console.log(' 完成');

    // Phase 2: Upscale
    let currentFramesDir = framesDir;
    if (needsUpscale) {
      console.log('\n--- 阶段 2/5: 画质超分 (Real-ESRGAN) ---');
      await realEsrgan.processFrames(framesDir, upscaledDir, {
        scaleFactor,
        totalFrames: totalSourceFrames,
        gpuId: 0,
        tileSize: scaleFactor >= 4 ? 256 : 512,
      }, (p) => {
        process.stdout.write(`\r  超分处理: ${Math.round(p.progress * 100)}%`);
      });
      console.log(' 完成');
      currentFramesDir = upscaledDir;
    }

    // Phase 3: Interpolate (single 2x pass, FFmpeg fps filter handles exact target)
    if (needsInterpolate) {
      console.log('\n--- 阶段 3/5: 帧率插值 (RIFE) ---');
      await rife.processFrames(currentFramesDir, interpolatedDir, {
        multiplier: 2,
        gpuId: 0,
        totalFrames: totalSourceFrames,
      }, (p) => {
        process.stdout.write(`\r  插帧处理: ${Math.round(p.progress * 100)}%`);
      });
      currentFramesDir = interpolatedDir;
      console.log(' 完成');
    }

    // Phase 4: Encode (with scale + fps filter to hit exact target)
    console.log('\n--- 阶段 4/5: 编码输出 (NVENC) ---');
    const ext = path.extname(inputPath);
    const base = path.basename(inputPath, ext);
    const outputFileName = base + '_' + qualityPresetId + '_' + frameRatePresetId + ext;
    const rawOutputPath = path.join(tempBase, base + '_raw' + ext);
    const finalOutputPath = path.join(outputDir, outputFileName);

    // Bitrate calculated for target resolution
    const pixels = targetWidth * targetHeight;
    const bitrate = Math.round((pixels * targetFps * 0.07) / 1000 * (qualityPreset.bitrateMultiplier || 1.0));

    const totalOutputFrames = Math.ceil(targetFps * sourceDuration);
    await ffmpeg.encodeFrames(currentFramesDir, rawOutputPath, {
      width: upscaledWidth,
      height: upscaledHeight,
      fps: rifeOutputFps,
      scaleWidth: targetWidth,
      scaleHeight: targetHeight,
      scaleFps: targetFps,
      bitrate, codec: 'h264', hdr: qualityPreset.hdr || false,
    }, totalOutputFrames, (p) => {
      process.stdout.write(`\r  编码: ${Math.round(p.progress * 100)}%`);
    });
    console.log(' 完成');

    // Phase 5: Mux audio
    console.log('\n--- 阶段 5/5: 合成音轨 ---');
    await ffmpeg.muxAudio(inputPath, rawOutputPath, finalOutputPath);
    console.log(' 完成');

    // Cleanup
    try { fs.promises.rm(tempBase, { recursive: true, force: true }); } catch (_) {}

    const elapsed = ((Date.now() - startTime) / 1000);
    const min = Math.floor(elapsed / 60);
    const sec = Math.round(elapsed % 60);

    console.log('\n' + '='.repeat(60));
    console.log(`  处理完成! 耗时: ${min}分${sec}秒`);
    console.log(`  输出文件: ${finalOutputPath}`);
    console.log('='.repeat(60));

    // ── Subtitle generation (if --subtitle flag set) ──
    if (doSubtitle) {
      console.log('\n--- 字幕生成 ---');
      const subtitle = new SubtitleService();
      const subCheck = await subtitle.checkAvailable();
      if (!subCheck.available) {
        console.error(`  字幕功能不可用: ${subCheck.reason}`);
      } else {
        try {
          const nameBase = base + '_' + qualityPresetId + '_' + frameRatePresetId;
          let srtPath = path.join(outputDir, nameBase + '.srt');
          await subtitle.generateSubtitles(finalOutputPath, srtPath, {
            language: subtitleLang,
            onProgress: (p) => {
              if (p.phase === 'extract_audio') console.log('  提取音频...');
              else if (p.phase === 'transcribe') process.stdout.write(`\r  语音识别中... ${p.message || ''}`);
              else if (p.phase === 'done') console.log('\n  字幕完成!');
            },
          });

          if (doTranslate) {
            console.log('  翻译为中文...');
            const zhSrt = path.join(outputDir, nameBase + '.zh.srt');
            await subtitle.translateSRT(srtPath, zhSrt, {
              onProgress: (p) => {
                if (p.phase === 'translate') console.log('  加载翻译模型...');
                else if (p.phase === 'translate_done') console.log('  翻译完成!');
              },
            });
            srtPath = zhSrt;
          }
          console.log(`  字幕文件: ${srtPath}`);
        } catch (e) {
          console.error(`  字幕生成失败: ${e.message}`);
        }
      }
    }

  } catch (err) {
    console.error('\n处理失败:', err.message);
    try { fs.promises.rm(tempBase, { recursive: true, force: true }); } catch (_) {}
    process.exit(1);
  }
}

async function subtitleOnly(inputVideo, outputSrt, language, doTranslate = false) {
  const inputPath = path.resolve(inputVideo);
  const outputPath = path.resolve(outputSrt);

  if (!fs.existsSync(inputPath)) {
    console.error('输入文件不存在:', inputPath);
    process.exit(1);
  }

  const ffmpeg = new FFmpegService();
  const subtitle = new SubtitleService();

  console.log('='.repeat(60));
  console.log('  VideoEnhancer 字幕提取' + (doTranslate ? ' + 翻译' : ''));
  console.log('='.repeat(60));
  console.log(`  输入: ${inputPath}`);
  console.log(`  输出: ${outputPath}`);
  console.log(`  语言: ${language}` + (doTranslate ? ' → 中文' : ''));
  console.log('='.repeat(60));

  // Check environment
  console.log('\n--- 环境检查 ---');
  const ff = await ffmpeg.checkAvailable();
  console.log(`  FFmpeg: ${ff.available ? `OK (${ff.version})` : 'MISSING'}`);
  if (!ff.available) {
    console.error('需要 FFmpeg 才能提取音频');
    process.exit(1);
  }

  const subCheck = await subtitle.checkAvailable();
  console.log(`  ASR (FunASR): ${subCheck.available ? `OK (${subCheck.funasrVersion})` : `MISSING - ${subCheck.reason}`}`);
  if (!subCheck.available) {
    console.error('ASR 模型不可用，请检查 Python 环境和 FunASR 安装');
    process.exit(1);
  }

  console.log('\n--- 生成字幕 ---');
  try {
    let srtOut = outputPath;
    if (doTranslate) {
      // Generate original language SRT first, then translate
      const origSrt = outputPath.replace(/\.zh\.srt$/, '.srt');
      srtOut = origSrt;
    }
    await subtitle.generateSubtitles(inputPath, srtOut, {
      language,
      onProgress: (p) => {
        if (p.phase === 'extract_audio') console.log('  提取音频...');
        else if (p.phase === 'transcribe') process.stdout.write(`\r  语音识别中... ${p.message || ''}`);
        else if (p.phase === 'done') console.log('\n  完成!');
      },
    });

    if (doTranslate) {
      console.log('\n--- 翻译为中文 ---');
      await subtitle.translateSRT(srtOut, outputPath, {
        onProgress: (p) => {
          if (p.phase === 'translate') console.log('  加载翻译模型...');
          else if (p.phase === 'translate_done') console.log('  翻译完成!');
        },
      });
      console.log(`\n中文翻译字幕已保存至: ${outputPath}`);
    } else {
      console.log(`\n字幕已保存至: ${srtOut}`);
    }
  } catch (e) {
    console.error('字幕生成失败:', e.message);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('致命错误:', err);
  process.exit(1);
});
