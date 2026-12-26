/**
 * Best-effort disk space check.
 *
 * Node has no portable free-space API.
 *  - On Windows we delegate to PowerShell + .NET's
 *    System.IO.DriveInfo.AvailableFreeSpace. The output is a number
 *    (no codepage issues), and PowerShell is guaranteed to be on PATH
 *    on every Windows install that can run Electron.
 *  - On POSIX we shell out to `df -kP`, which prints the "Avail" column
 *    in 1K blocks.
 * Errors are caught and treated as "unknown" rather than failing the
 * call site, so the rest of the app still works on stripped-down systems.
 */

const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);

async function getFreeBytes(dir) {
  if (process.platform === 'win32') {
    // Resolve to a drive root, e.g. "C:\".
    const match = /^([A-Za-z]:)[\\/]?/.exec(dir || process.cwd() || '');
    const driveLetter = match ? match[1][0] : 'C';
    // Validate: only single A-Z letter allowed to prevent PowerShell injection.
    if (!/^[A-Za-z]$/.test(driveLetter)) throw new Error('Invalid drive letter');
    // PowerShell returns just the integer, no encoding / locale games.
    const ps =
      `(Get-PSDrive -Name '${driveLetter}').Free`;
    const { stdout } = await execFileAsync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 5000 });
    const n = parseInt(stdout.trim(), 10);
    if (!Number.isFinite(n) || n <= 0) throw new Error('PSDrive.Free unrecognised');
    return n;
  }

  // POSIX: df -kP prints "Avail" column in 1K blocks
  const { stdout } = await execFileAsync('df', ['-kP', dir || '/'], { timeout: 5000 });
  const lines = stdout.trim().split('\n');
  if (lines.length < 2) throw new Error('df output unrecognised');
  const cols = lines[1].split(/\s+/);
  const availKB = parseInt(cols[3], 10);
  if (!Number.isFinite(availKB)) throw new Error('df avail column not a number');
  return availKB * 1024;
}

/**
 * Estimate bytes needed for the intermediate frame directories of a
 * single task.
 *
 * The pipeline stores frames as PNG. Real-world PNG sizes vary wildly
 * with content (a still frame compresses to ~50KB, a noisy one to 1MB+),
 * but a rule-of-thumb for natural content at q=2 is ~0.3 bytes per pixel.
 * We use a conservative 0.5 B/px so the warning still fires on tight
 * drives but doesn't scare users with worst-case numbers.
 *
 * The pipeline keeps source frames alive while the upscale pass runs,
 * and the upscale output alive while RIFE runs. We assume the worst
 * case is the larger of the two, since by the time a stage finishes
 * the previous stage's directory is removed.
 *
 * @param {{ sourceWidth, sourceHeight, sourceFps, sourceDuration,
 *           targetWidth, targetHeight, targetFps }} p
 */
function estimateTempBytes(p) {
  const sourceFrames = Math.ceil(p.sourceFps * p.sourceDuration);
  const targetFrames = Math.ceil(p.targetFps * p.sourceDuration);

  const sourceBytes = sourceFrames * p.sourceWidth * p.sourceHeight * 0.5;
  const targetBytes = targetFrames * p.targetWidth * p.targetHeight * 0.5;

  // source and target never both live on disk at full size:
  // source is deleted as soon as upscale finishes, target as soon as
  // encode finishes. So the worst peak is the larger of the two.
  return Math.max(sourceBytes, targetBytes);
}

/**
 * Pure shortage classifier — no I/O, so it's unit-testable.
 *
 * Given the free bytes actually available and the bytes a job needs, decide
 * whether the situation is OK, a soft warning, or a fatal block. The
 * `fatalThreshold` (default 0.5) sets the boundary: free space below
 * `requiredBytes * fatalThreshold` is fatal.
 *
 * Returns { ok, fatal, message } — callers merge in drive/freeBytes/etc.
 */
function classifySpace(freeBytes, requiredBytes, fatalThreshold = 0.5) {
  if (freeBytes >= requiredBytes) {
    return { ok: true, fatal: false, message: null };
  }
  const fatal = freeBytes < requiredBytes * fatalThreshold;
  return {
    ok: false,
    fatal,
    message: `需要 ${formatBytes(requiredBytes)}，仅剩 ${formatBytes(freeBytes)}` +
             (fatal ? '（严重不足）' : ''),
  };
}

/**
 * Check whether `dir` has at least `requiredBytes` free.
 * Returns { ok, freeBytes, requiredBytes, message, unknown, fatal }.
 * `ok=false` is informational; the caller decides what to do.
 *
 * @param {number} [fatalThreshold=0.5] - When free space is below this
 *   fraction of requiredBytes, `fatal` is set true so callers can hard-block
 *   the operation instead of just warning. E.g. 0.5 means "needs 100GB but
 *   only 40GB free → fatal; 60GB free → warn".
 */
async function checkDiskSpace(dir, requiredBytes, fatalThreshold = 0.5) {
  let freeBytes = 0;
  try {
    freeBytes = await getFreeBytes(dir);
  } catch (_) {
    return { ok: true, freeBytes: 0, requiredBytes, message: null, unknown: true, fatal: false };
  }
  const verdict = classifySpace(freeBytes, requiredBytes, fatalThreshold);
  if (verdict.ok) {
    return { ok: true, freeBytes, requiredBytes, message: null, unknown: false, fatal: false };
  }
  return {
    ok: false, freeBytes, requiredBytes, unknown: false, fatal: verdict.fatal,
    message: `磁盘空间不足：${verdict.message}`,
  };
}

/**
 * Check free space on a specific drive root (e.g. "D:\\", "E:\\").
 * Convenience wrapper around getFreeBytes + the same ok/fatal logic as
 * checkDiskSpace, but keyed by drive so callers can report WHICH drive is
 * short when a batch spans multiple drives.
 */
async function checkDriveSpace(driveRoot, requiredBytes, fatalThreshold = 0.5) {
  let freeBytes = 0;
  try {
    freeBytes = await getFreeBytes(driveRoot);
  } catch (_) {
    return { ok: true, drive: driveRoot, freeBytes: 0, requiredBytes, unknown: true, fatal: false };
  }
  const verdict = classifySpace(freeBytes, requiredBytes, fatalThreshold);
  if (verdict.ok) {
    return { ok: true, drive: driveRoot, freeBytes, requiredBytes, unknown: false, fatal: false };
  }
  return {
    ok: false, drive: driveRoot, freeBytes, requiredBytes, unknown: false,
    fatal: verdict.fatal,
    message: `磁盘 ${driveRoot} 空间不足：${verdict.message}`,
  };
}

function formatBytes(b) {
  if (!Number.isFinite(b) || b <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

module.exports = {
  getFreeBytes,
  estimateTempBytes,
  checkDiskSpace,
  checkDriveSpace,
  classifySpace,
  formatBytes,
};
