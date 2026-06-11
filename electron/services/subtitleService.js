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
   */
  async burnSubtitles(videoPath, srtPath, outputPath, onSpawn = null) {
    const args = [
      '-hide_banner', '-loglevel', 'info',
      '-i', videoPath,
      '-vf', `subtitles=${srtPath}:force_style='FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2'`,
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

module.exports = SubtitleService;
