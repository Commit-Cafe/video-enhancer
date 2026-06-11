/**
 * Environment Check Script
 *
 * Validates that all required external tools are available:
 *  - FFmpeg 6.0+ (with NVENC/NVDEC support)
 *  - Real-ESRGAN (realesrgan-ncnn-vulkan)
 *  - RIFE (rife-ncnn-vulkan)
 *  - NVIDIA GPU with CUDA support
 *  - Node.js and npm
 */

const { execFile, exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const util = require('util');

const execAsync = util.promisify(exec);
const execFileAsync = util.promisify(execFile);

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const RESET = '\x1b[0m';

function logOk(msg) { console.log(`${GREEN}  [OK]${RESET} ${msg}`); }
function logErr(msg) { console.log(`${RED}  [FAIL]${RESET} ${msg}`); }
function logWarn(msg) { console.log(`${YELLOW}  [WARN]${RESET} ${msg}`); }
function logInfo(msg) { console.log(`${CYAN}  [INFO]${RESET} ${msg}`); }

async function checkNode() {
  console.log('\n--- Node.js ---');
  try {
    const { stdout } = await execAsync('node --version');
    logOk(`Node.js ${stdout.trim()}`);
  } catch {
    logErr('Node.js not found. Install Node.js 18+ from https://nodejs.org');
    return false;
  }
  return true;
}

async function checkFFmpeg() {
  console.log('\n--- FFmpeg ---');
  const binDir = path.join(__dirname, '..', 'resources', 'bin');

  // Check bundled
  const bundledFfmpeg = path.join(binDir, 'ffmpeg.exe');
  const bundledFfprobe = path.join(binDir, 'ffprobe.exe');

  let ffmpegCmd = 'ffmpeg';
  let ffprobeCmd = 'ffprobe';

  if (fs.existsSync(bundledFfmpeg)) {
    ffmpegCmd = bundledFfmpeg;
    logInfo(`Using bundled FFmpeg: ${bundledFfmpeg}`);
  }

  if (fs.existsSync(bundledFfprobe)) {
    ffprobeCmd = bundledFfprobe;
  }

  try {
    const { stdout } = await execFileAsync(ffmpegCmd, ['-version'], { timeout: 10000 });
    const versionMatch = stdout.match(/ffmpeg version (\S+)/);
    const version = versionMatch ? versionMatch[1] : 'unknown';
    logOk(`FFmpeg version: ${version}`);

    // Check NVENC support
    try {
      const { stdout: encoders } = await execFileAsync(ffmpegCmd, ['-hide_banner', '-encoders'], { timeout: 10000 });
      if (encoders.includes('h264_nvenc') && encoders.includes('hevc_nvenc')) {
        logOk('NVENC hardware encoding supported (h264_nvenc, hevc_nvenc)');
      } else {
        logWarn('NVENC encoders not found. Hardware encoding may not work.');
      }
    } catch {
      logWarn('Could not check encoder list');
    }

    // Check NVDEC support
    try {
      const { stdout: hwaccels } = await execFileAsync(ffmpegCmd, ['-hide_banner', '-hwaccels'], { timeout: 10000 });
      if (hwaccels.includes('cuda')) {
        logOk('CUDA hardware decoding supported');
      } else {
        logWarn('CUDA hwaccel not found');
      }
    } catch {
      logWarn('Could not check hwaccel list');
    }
  } catch {
    logErr('FFmpeg not found. Download FFmpeg 6.0+ from https://ffmpeg.org and place in resources/bin/');
    logInfo('  Expected: resources/bin/ffmpeg.exe');
    logInfo('  Expected: resources/bin/ffprobe.exe');
    return false;
  }

  return true;
}

async function checkRealEsrgan() {
  console.log('\n--- Real-ESRGAN ---');
  const binDir = path.join(__dirname, '..', 'resources', 'bin');
  const exeNames = ['realesrgan-ncnn-vulkan.exe', 'realesrgan.exe'];

  let found = null;
  for (const name of exeNames) {
    const fullPath = path.join(binDir, name);
    if (fs.existsSync(fullPath)) {
      found = fullPath;
      break;
    }
  }

  if (!found) {
    // Check system PATH
    try {
      await execFileAsync('realesrgan-ncnn-vulkan', ['-h'], { timeout: 10000 });
      found = 'realesrgan-ncnn-vulkan';
    } catch {}
  }

  if (found) {
    logOk(`Real-ESRGAN found: ${found}`);

    // Check models
    const modelDir = path.join(binDir, 'models');
    if (fs.existsSync(modelDir)) {
      const models = fs.readdirSync(modelDir).filter((f) => f.includes('realesrgan'));
      if (models.length > 0) {
        logOk(`Models found: ${models.join(', ')}`);
      } else {
        logWarn('No Real-ESRGAN models found in models/ directory');
      }
    } else {
      logWarn('Models directory not found: resources/bin/models/');
    }
  } else {
    logErr('Real-ESRGAN not found.');
    logInfo('  Download from: https://github.com/xinntao/Real-ESRGAN');
    logInfo('  Place in: resources/bin/realesrgan-ncnn-vulkan.exe');
    return false;
  }

  return true;
}

async function checkRife() {
  console.log('\n--- RIFE ---');
  const binDir = path.join(__dirname, '..', 'resources', 'bin');
  const exeNames = ['rife-ncnn-vulkan.exe', 'rife.exe'];

  let found = null;
  for (const name of exeNames) {
    const fullPath = path.join(binDir, name);
    if (fs.existsSync(fullPath)) {
      found = fullPath;
      break;
    }
  }

  if (!found) {
    try {
      await execFileAsync('rife-ncnn-vulkan', ['-h'], { timeout: 10000 });
      found = 'rife-ncnn-vulkan';
    } catch {}
  }

  if (found) {
    logOk(`RIFE found: ${found}`);
  } else {
    logErr('RIFE not found.');
    logInfo('  Download from: https://github.com/nihui/rife-ncnn-vulkan');
    logInfo('  Place in: resources/bin/rife-ncnn-vulkan.exe');
    return false;
  }

  return true;
}

async function checkNvidiaGpu() {
  console.log('\n--- NVIDIA GPU ---');

  try {
    const { stdout } = await execFileAsync('nvidia-smi', [
      '--query-gpu=name,driver_version,memory.total',
      '--format=csv,noheader',
    ], { timeout: 5000 });

    const parts = stdout.trim().split(',').map((s) => s.trim());
    logOk(`GPU: ${parts[0]}`);
    logOk(`Driver: ${parts[1]}`);
    logOk(`VRAM: ${parts[2]}`);

    if (parts[0].includes('RTX 4060')) {
      logOk('RTX 4060 detected - optimal performance expected');
    } else if (parts[0].includes('RTX')) {
      logInfo('RTX GPU detected - should work but benchmarks are calibrated for RTX 4060');
    }
  } catch {
    logErr('nvidia-smi not found. No NVIDIA GPU detected or drivers not installed.');
    return false;
  }

  return true;
}

async function main() {
  console.log('='.repeat(60));
  console.log('  VideoEnhancer - Environment Check');
  console.log('='.repeat(60));

  let allOk = true;

  if (!(await checkNode())) allOk = false;
  if (!(await checkFFmpeg())) allOk = false;
  if (!(await checkRealEsrgan())) allOk = false;
  if (!(await checkRife())) allOk = false;
  if (!(await checkNvidiaGpu())) allOk = false;

  console.log('\n' + '='.repeat(60));
  if (allOk) {
    console.log(`${GREEN}  All checks passed! Ready to run.${RESET}`);
  } else {
    console.log(`${YELLOW}  Some checks failed. See above for details.${RESET}`);
    console.log(`${CYAN}  The application will still start but may not work correctly.${RESET}`);
  }
  console.log('='.repeat(60) + '\n');
}

main().catch(console.error);
