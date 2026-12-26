const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const util = require('util');
const { findBin } = require('./binPaths');

const execFileAsync = util.promisify(execFile);

const ASR_SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'asr_transcribe.py');
const TRANSLATE_SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'srt_translate.py');

class SubtitleService {
  constructor() {
    this.pythonPath = this._findPython();
    this.ffmpegPath = findBin(['ffmpeg.exe', 'ffmpeg'], 'ffmpeg');
  }

  _findPython() {
    // Try common Python paths on Windows
    const candidates = [
      path.join(process.env.USERPROFILE || '', 'anaconda3', 'python.exe'),
      path.join(process.env.USERPROFILE || '', 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe'),
      'python3',
      'python',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'python'; // fallback to PATH
  }

  async checkAvailable() {
    try {
      if (!fs.existsSync(ASR_SCRIPT)) {
        return { available: false, reason: 'ASR script not found: ' + ASR_SCRIPT };
      }
      const { stdout } = await execFileAsync(this.pythonPath, ['-c', 'import funasr; print(funasr.__version__)'], { timeout: 15000 });
      return { available: true, funasrVersion: stdout.trim() };
    } catch (e) {
      return { available: false, reason: e.message };
    }
  }

  /**
   * Generate SRT subtitles for a video file.
   *
   * @param {string} videoPath - Path to the video file
   * @param {string} outputSrt  - Path for the output SRT file
   * @param {object} opts       - { language?: string, onProgress?: function }
   * @returns {Promise<string>} - Path to the generated SRT file
   */
  async generateSubtitles(videoPath, outputSrt, opts = {}) {
    const { language = 'auto', onProgress } = opts;
    const audioPath = outputSrt.replace(/\.srt$/i, '_audio.wav');

    if (onProgress) onProgress({ phase: 'extract_audio', progress: 0 });

    // Step 1: Extract audio (16kHz mono WAV)
    await this._extractAudio(videoPath, audioPath);

    if (onProgress) onProgress({ phase: 'transcribe', progress: 0.3 });

    // Step 2: Run ASR
    const args = [ASR_SCRIPT, audioPath, outputSrt, language];
    // Proxy/cert settings come from the user's environment, not hardcoded.
    // Users who need a proxy should set HTTP_PROXY / HTTPS_PROXY in their
    // system environment or in a .env file before launching the app.
    const env = {
      ...process.env,
      NO_PROXY: process.env.NO_PROXY || 'localhost,127.0.0.1,::1',
      HF_ENDPOINT: process.env.HF_ENDPOINT || '',
    };

    return new Promise((resolve, reject) => {
      const proc = spawn(this.pythonPath, args, { env, cwd: path.dirname(ASR_SCRIPT) });
      let stderr = '';

      proc.stderr.on('data', (data) => {
        const text = data.toString();
        stderr += text;
        // Parse progress from tqdm output if needed
        if (onProgress && text.includes('%')) {
          onProgress({ phase: 'transcribe', message: text.trim() });
        }
      });

      proc.on('close', (code) => {
        // Clean up temp audio
        try { fs.unlinkSync(audioPath); } catch (_) {}

        if (code === 0 && fs.existsSync(outputSrt)) {
          if (onProgress) onProgress({ phase: 'done', progress: 1.0 });
          resolve(outputSrt);
        } else {
          reject(new Error(`ASR failed with code ${code}: ${stderr.slice(-500)}`));
        }
      });

      proc.on('error', (err) => {
        try { fs.unlinkSync(audioPath); } catch (_) {}
        reject(new Error(`Failed to start ASR: ${err.message}`));
      });
    });
  }

  /**
   * Translate an SRT file to Chinese using local OPUS-MT models.
   * ja→en→zh (two-step) and en→zh (direct).
   *
   * @param {string} inputSrt  - Source SRT file path
   * @param {string} outputSrt  - Translated SRT output path
   * @param {object} opts      - { onProgress?: function }
   * @returns {Promise<string>} - Path to the translated SRT file
   */
  async translateSRT(inputSrt, outputSrt, opts = {}) {
    const { onProgress } = opts;
    if (!fs.existsSync(TRANSLATE_SCRIPT)) {
      throw new Error('Translation script not found: ' + TRANSLATE_SCRIPT);
    }

    if (onProgress) onProgress({ phase: 'translate', progress: 0 });

    const args = [TRANSLATE_SCRIPT, inputSrt, outputSrt];
    const env = {
      ...process.env,
      NO_PROXY: process.env.NO_PROXY || 'localhost,127.0.0.1,::1',
      HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
    };

    return new Promise((resolve, reject) => {
      const proc = spawn(this.pythonPath, args, { env, cwd: path.dirname(TRANSLATE_SCRIPT) });
      let stderr = '';

      proc.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      proc.on('close', (code) => {
        if (code === 0 && fs.existsSync(outputSrt)) {
          if (onProgress) onProgress({ phase: 'translate_done', progress: 1.0 });
          resolve(outputSrt);
        } else {
          reject(new Error(`Translation failed with code ${code}: ${stderr.slice(-500)}`));
        }
      });

      proc.on('error', (err) => {
        reject(new Error(`Failed to start translation: ${err.message}`));
      });
    });
  }

  /**
   * Extract audio track from video as 16kHz mono WAV.
   */
  _extractAudio(videoPath, audioPath) {
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-i', videoPath,
      '-vn',                // no video
      '-acodec', 'pcm_s16le',
      '-ar', '16000',
      '-ac', '1',
      '-y', audioPath,
    ];

    return new Promise((resolve, reject) => {
      const proc = spawn(this.ffmpegPath, args);
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg audio extraction failed with code ${code}`));
      });
      proc.on('error', (err) => reject(new Error(`FFmpeg error: ${err.message}`)));
    });
  }

  /**
   * Burn subtitles into a video (optional, uses FFmpeg subtitles filter).
   *
   * The SRT path MUST be escaped for the `subtitles` filter on Windows:
   * backslashes and colons are special inside filter argument parsing
   * (':' separates options, '\' is the escape char). An unescaped path
   * like `E:\dir\sub.srt` makes FFmpeg fail with
   * "Error opening output files: Invalid argument". We mirror the escaping
   * used by FFmpegService.muxAudio for the same filter.
   *
   * @param {number} [opts.height] - Source video height; used to scale the
   *   font so subtitles look right on both 1080p and 4K. Defaults to 1080.
   */
  async burnSubtitles(videoPath, srtPath, outputPath, onSpawn = null, opts = {}) {
    const escapedSrt = srtPath.replace(/\\/g, '/').replace(/:/g, '\\:');
    const style = buildSubtitleStyle(opts.height);
    const args = [
      '-hide_banner', '-loglevel', 'info',
      '-i', videoPath,
      '-vf', `subtitles='${escapedSrt}':force_style='${style}'`,
      '-c:v', 'h264_nvenc',
      '-preset', 'p4',
      '-c:a', 'copy',
      '-y', outputPath,
    ];

    return new Promise((resolve, reject) => {
      const proc = spawn(this.ffmpegPath, args);
      if (onSpawn) { try { onSpawn(proc); } catch (_) {} }

      let stderr = '';
      proc.stderr.on('data', (d) => { stderr += d.toString(); });

      proc.on('close', (code) => {
        if (code === 0) resolve(outputPath);
        else reject(new Error(`Subtitle burn failed with code ${code}: ${stderr.slice(-500)}`));
      });
      proc.on('error', (err) => reject(new Error(`FFmpeg error: ${err.message}`)));
    });
  }
}

/**
 * Build a libass `force_style` string for the FFmpeg `subtitles` filter.
 *
 * Font size scales with the source video height so subtitles are neither
 * tiny on 4K nor gigantic on 720p. Outline/shadow/margins are tuned for
 * readability without overflowing the screen — combined with the per-line
 * wrapping done in srt_translate.py this keeps long Chinese lines on screen.
 *
 * @param {number} [videoHeight=1080]
 * @returns {string} comma-separated libass style options
 */
function buildSubtitleStyle(videoHeight = 1080) {
  // Scale font roughly with height: ~16 at 1080p, ~30 at 4K, ~11 at 720p.
  const fontSize = Math.max(10, Math.round(videoHeight / 67));
  const outline = videoHeight >= 2160 ? 3 : 2;
  const marginV = Math.round(videoHeight / 49); // ~22 at 1080p, ~44 at 4K
  return [
    `FontSize=${fontSize}`,
    'PrimaryColour=&H00FFFFFF',       // white
    'OutlineColour=&H00000000',       // black outline
    `Outline=${outline}`,
    'Shadow=1',
    'ShadowColour=&H80000000',
    `MarginV=${marginV}`,
    'Alignment=2',                    // bottom-center
    'BorderStyle=1',                  // outline + opaque box off (use outline)
  ].join(',');
}

module.exports = SubtitleService;
module.exports.buildSubtitleStyle = buildSubtitleStyle;
