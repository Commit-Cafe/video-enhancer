/**
 * Persisted user settings.
 *
 * Stored as a flat JSON file in `app.getPath('userData')` so the file
 * survives app updates (the userData dir is preserved across installs
 * by electron-builder) and stays out of the project tree entirely.
 *
 * We deliberately do not use electron-store: one more dependency for
 * ~60 lines of code is a poor trade, and a plain JSON file is easy
 * for the user to inspect / edit / back up.
 *
 * Concurrency:
 *  - All reads/writes go through a single in-memory cache + a queue
 *    so concurrent `set(key, value)` calls don't clobber each other.
 *  - Writes are atomic-ish: write to <file>.tmp then rename, so a
 *    crash mid-write leaves the previous good file intact.
 */

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  qualityPreset: '',
  frameRatePreset: '',
  outputDir: '',
  subtitleEnabled: false,
};

// Keys we will accept from a loaded file. Anything else is dropped to
// keep the on-disk schema from growing stale entries forever.
const ALLOWED_KEYS = Object.keys(DEFAULTS);

class Settings {
  constructor(filePath) {
    this.filePath = filePath;
    this._cache = { ...DEFAULTS };
    this._writeQueue = Promise.resolve();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return { ...DEFAULTS };
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { ...DEFAULTS };
      const clean = { ...DEFAULTS };
      for (const k of ALLOWED_KEYS) {
        if (typeof parsed[k] === typeof DEFAULTS[k]) clean[k] = parsed[k];
      }
      this._cache = clean;
      return { ...this._cache };
    } catch (_) {
      // Corrupt file: rename it out of the way so the user can recover it,
      // and fall back to defaults so the app still starts.
      try {
        fs.renameSync(this.filePath, this.filePath + '.corrupt-' + Date.now());
      } catch (__) {}
      return { ...DEFAULTS };
    }
  }

  get(key) {
    return this._cache[key];
  }

  getAll() {
    return { ...this._cache };
  }

  /**
   * Merge `patch` into the cache and persist.
   * Returns a promise that resolves to the new full state once the
   * write has been flushed. Callers can `await` it for tests; in the
   * IPC handler we don't await (fire-and-forget) since the user's UI
   * doesn't need to wait for disk.
   */
  set(patch) {
    const clean = {};
    for (const k of ALLOWED_KEYS) {
      if (k in patch && typeof patch[k] === typeof DEFAULTS[k]) {
        clean[k] = patch[k];
      }
    }
    this._cache = { ...this._cache, ...clean };
    // Serialise writes so two rapid set() calls don't race on the file.
    const next = this._writeQueue.then(() => this._flush()).catch(() => {});
    this._writeQueue = next;
    return next.then(() => ({ ...this._cache }));
  }

  async _flush() {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = this.filePath + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(this._cache, null, 2), 'utf8');
    await fs.promises.rename(tmp, this.filePath);
  }
}

module.exports = { Settings, DEFAULTS };
