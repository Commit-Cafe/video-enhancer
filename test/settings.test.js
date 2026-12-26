// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Settings, DEFAULTS } from '../electron/services/settings.js';

let tmpDir;
let filePath;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-enhancer-settings-'));
  filePath = path.join(tmpDir, 'settings.json');
});

describe('Settings', () => {
  it('returns defaults when no file exists', () => {
    const s = new Settings(filePath);
    const loaded = s.load();
    expect(loaded).toEqual(DEFAULTS);
    expect(s.getAll()).toEqual(DEFAULTS);
  });

  it('round-trips a set() to disk and back via a fresh instance', async () => {
    const a = new Settings(filePath);
    a.load();
    await a.set({ qualityPreset: '1080p-to-4k', outputDir: 'C:/out' });

    const b = new Settings(filePath);
    const loaded = b.load();
    expect(loaded.qualityPreset).toBe('1080p-to-4k');
    expect(loaded.outputDir).toBe('C:/out');
    expect(loaded.frameRatePreset).toBe(''); // untouched -> still default
  });

  it('drops unknown keys instead of letting the schema drift', async () => {
    fs.writeFileSync(filePath, JSON.stringify({
      qualityPreset: 'hdr',
      somethingNew: 'leftover',
      outputDir: 12345, // wrong type
    }), 'utf8');

    const s = new Settings(filePath);
    const loaded = s.load();
    expect(loaded.qualityPreset).toBe('hdr');
    expect(loaded.outputDir).toBe(''); // wrong type was dropped
    expect(loaded).not.toHaveProperty('somethingNew');
  });

  it('recovers from a corrupt JSON file by falling back to defaults', () => {
    fs.writeFileSync(filePath, '{not json', 'utf8');
    const s = new Settings(filePath);
    const loaded = s.load();
    expect(loaded).toEqual(DEFAULTS);
    // The corrupt file is renamed aside so the next load is clean.
    const remains = fs.readdirSync(tmpDir).filter((f) => f.startsWith('settings.json.corrupt-'));
    expect(remains.length).toBe(1);
  });

  it('set() with no valid keys is a no-op (still returns the cache)', async () => {
    const s = new Settings(filePath);
    s.load();
    const before = s.getAll();
    const after = await s.set({ somethingElse: 'x', qualityPreset: 12345 });
    expect(after).toEqual(before);
  });

  it('serialises concurrent writes so they cannot clobber each other', async () => {
    const s = new Settings(filePath);
    s.load();
    // Fire 50 concurrent set() calls. The internal queue must serialise
    // them so the final on-disk state has one consistent value.
    const promises = [];
    for (let i = 0; i < 50; i++) {
      promises.push(s.set({ outputDir: `C:/out/${i}` }));
    }
    await Promise.all(promises);
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    expect(typeof onDisk.outputDir).toBe('string');
    expect(onDisk.outputDir.startsWith('C:/out/')).toBe(true);
  });
});
