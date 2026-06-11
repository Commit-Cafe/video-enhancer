/**
 * Batch process videos to 1080p 60fps.
 * Usage:
 *   node batch_process.js <source-dir> <output-dir> [--subtitle] [--translate]
 *
 * Examples:
 *   node batch_process.js "E:\\src" "E:\\out"
 *   node batch_process.js "E:\\src" "E:\\out" --subtitle
 *   node batch_process.js "E:\\src" "E:\\out" --subtitle --translate
 */
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

const args = process.argv.slice(2);
const sourceDir = args[0];
const outputDir = args[1];
const extraFlags = args.slice(2).join(' ');

if (!sourceDir || !outputDir) {
  console.error('Usage: node batch_process.js <source-dir> <output-dir> [--subtitle] [--translate]');
  process.exit(1);
}

const src = path.resolve(sourceDir);
const out = path.resolve(outputDir);

if (!fs.existsSync(src)) {
  console.error(`Source directory not found: ${src}`);
  process.exit(1);
}

fs.mkdirSync(out, { recursive: true });

// Find video files
const VIDEO_EXTS = ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.wmv'];
const allFiles = fs.readdirSync(src);
const videos = allFiles
  .map(f => path.join(src, f))
  .filter(f => VIDEO_EXTS.includes(path.extname(f).toLowerCase()))
  .sort();

if (videos.length === 0) {
  console.error(`No video files found in: ${src}`);
  process.exit(1);
}

console.log('='.repeat(60));
console.log(`  Batch Process: ${videos.length} videos → 1080p 60fps`);
console.log(`  Source: ${src}`);
console.log(`  Output: ${out}`);
if (extraFlags) console.log(`  Flags: ${extraFlags}`);
console.log('='.repeat(60));
console.log('');

let success = 0;
let failed = 0;
const startTime = Date.now();
const cliPath = path.join(__dirname, '..', 'cli.js');

function detectVideo(videoPath) {
  try {
    const info = execSync(
      `ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate -of csv=p=0 "${videoPath}"`,
      { encoding: 'utf8', timeout: 15000 }
    ).trim();
    const parts = info.split(',');
    const w = parseInt(parts[0]);
    const h = parseInt(parts[1]);
    let fps = 0;
    if (parts[2]) {
      const [num, den] = parts[2].split('/').map(Number);
      fps = den > 0 ? Math.round(num / den) : 0;
    }
    return { width: w, height: h, fps };
  } catch {
    return null;
  }
}

function pickPresets(info) {
  const { width, height, fps } = info;
  let quality, fpsPreset;

  if (height <= 480) quality = '1080p-to-4k';
  else if (height <= 720) quality = '720p-to-1080p';
  else quality = '1080p-to-4k';

  if (fps <= 24) fpsPreset = '24-to-60';
  else if (fps < 60) fpsPreset = '30-to-60';
  else fpsPreset = 'no-change';

  return { quality, fpsPreset };
}

for (let i = 0; i < videos.length; i++) {
  const video = videos[i];
  const name = path.basename(video);
  const idx = i + 1;
  const base = path.basename(name, path.extname(name));

  console.log(`[${idx}/${videos.length}] ${name}`);

  // Skip already processed
  try {
    const existing = fs.readdirSync(out).filter(f => f.startsWith(base + '_'));
    if (existing.length > 0) {
      console.log(`  SKIP: already exists → ${existing[0]}`);
      success++;
      continue;
    }
  } catch {}

  // Detect
  const info = detectVideo(video);
  if (!info || isNaN(info.height)) {
    console.log('  SKIP: cannot detect video info');
    failed++;
    continue;
  }

  const { quality, fpsPreset } = pickPresets(info);
  console.log(`  ${info.width}x${info.height} @ ${info.fps}fps → ${quality} ${fpsPreset}`);

  // Run CLI
  try {
    const cmd = `node "${cliPath}" "${video}" "${out}" ${quality} ${fpsPreset} ${extraFlags}`;
    execSync(cmd, { stdio: 'inherit', timeout: 7200000 }); // 2h max per file
    console.log(`  OK: ${name}`);
    success++;
  } catch (e) {
    console.error(`  FAIL: ${name} (exit code ${e.status})`);
    failed++;
  }

  const elapsed = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(elapsed / 60);
  const s = elapsed % 60;
  console.log(`  Progress: ${idx}/${videos.length} done, elapsed ${m}m${s}s`);
  console.log('');
}

const totalElapsed = Math.floor((Date.now() - startTime) / 1000);
const tm = Math.floor(totalElapsed / 60);
console.log('='.repeat(60));
console.log(`  Batch complete: ${success} ok, ${failed} failed`);
console.log(`  Total time: ${tm}m${totalElapsed % 60}s`);
console.log('='.repeat(60));
