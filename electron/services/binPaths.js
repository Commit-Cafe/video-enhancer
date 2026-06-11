const path = require('path');
const fs = require('fs');

function findBinDir() {
  const dirs = [
    path.join(process.resourcesPath || '', 'bin'),
    path.join(__dirname, '..', '..', 'resources', 'bin'),
  ];
  // Common full-FFmpeg install locations (the minimal FFmpeg bundled with
  // some tools lacks image2/image2pipe muxers and PNG codec support).
  const extraDirs = [
    'D:\\ffmpeg\\ffmpeg-master-latest-win64-gpl-shared\\bin',
    'D:\\ffmpeg\\bin',
    'C:\\ffmpeg\\bin',
    path.join(process.env.LOCALAPPDATA || '', 'ffmpeg', 'bin'),
    path.join(process.env.PROGRAMFILES || '', 'FFmpeg', 'bin'),
  ];
  for (const d of extraDirs) {
    if (d && fs.existsSync(path.join(d, 'ffmpeg.exe'))) {
      dirs.push(d);
    }
  }
  return dirs;
}

function findModelDir() {
  const dirs = [
    path.join(process.resourcesPath || '', 'bin', 'models'),
    path.join(__dirname, '..', '..', 'resources', 'bin', 'models'),
    path.join(__dirname, '..', '..', 'models'),
  ];
  for (const d of dirs) {
    if (fs.existsSync(d)) return d;
  }
  return path.join(__dirname, '..', '..', 'resources', 'bin', 'models');
}

/**
 * Find a binary in the resource bin dirs.
 * @param {string[]} names - Candidate executable names (e.g. ['ffmpeg.exe', 'ffmpeg'])
 * @param {string} fallback - Fallback name (bare binary name for PATH lookup)
 * @returns {string} Resolved path or fallback
 */
function findBin(names, fallback) {
  for (const base of findBinDir()) {
    for (const name of names) {
      const fullPath = path.join(base, name);
      if (fs.existsSync(fullPath)) return fullPath;
    }
  }
  return fallback;
}

module.exports = { findBin, findModelDir };
