import { describe, it, expect } from 'vitest';
import {
  estimateTempBytes,
  formatBytes,
  classifySpace,
} from '../electron/services/diskSpace.js';

describe('diskSpace', () => {
  describe('estimateTempBytes', () => {
    it('scales linearly with duration', () => {
      const base = { sourceWidth: 1920, sourceHeight: 1080, sourceFps: 30,
                     targetWidth: 1920, targetHeight: 1080, targetFps: 30,
                     sourceDuration: 60 };
      const a = estimateTempBytes(base);
      const b = estimateTempBytes({ ...base, sourceDuration: 120 });
      expect(b).toBeCloseTo(a * 2, -3);
    });

    it('is dominated by the larger of source or target frames', () => {
      const small = estimateTempBytes({
        sourceWidth: 1920, sourceHeight: 1080, sourceFps: 30, sourceDuration: 60,
        targetWidth: 1920, targetHeight: 1080, targetFps: 30,
      });
      const big = estimateTempBytes({
        sourceWidth: 1920, sourceHeight: 1080, sourceFps: 30, sourceDuration: 60,
        targetWidth: 3840, targetHeight: 2160, targetFps: 60,
      });
      expect(big).toBeGreaterThan(small * 4); // 4x pixels * 2x frames => ~8x
    });

    it('returns 0 for zero-duration input', () => {
      expect(estimateTempBytes({
        sourceWidth: 1920, sourceHeight: 1080, sourceFps: 30, sourceDuration: 0,
        targetWidth: 1920, targetHeight: 1080, targetFps: 30,
      })).toBe(0);
    });

    it('produces sane numbers for typical 4K jobs (under 2TB for 1hr)', () => {
      // 1hr 1080p→4K 30→60fps should warn in the hundreds of GB,
      // not the multi-TB range that a naive raw-RGBA estimate gives.
      const b = estimateTempBytes({
        sourceWidth: 1920, sourceHeight: 1080, sourceFps: 30, sourceDuration: 3600,
        targetWidth: 3840, targetHeight: 2160, targetFps: 60,
      });
      const gb = b / 1024 / 1024 / 1024;
      expect(gb).toBeGreaterThan(100);
      expect(gb).toBeLessThan(2000);
    });
  });

  describe('formatBytes', () => {
    it('formats common ranges correctly', () => {
      expect(formatBytes(0)).toBe('0 B');
      expect(formatBytes(1024)).toBe('1.0 KB');
      expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
      expect(formatBytes(1024 * 1024 * 1024)).toBe('1.0 GB');
    });

    it('handles sub-unit values', () => {
      expect(formatBytes(500)).toBe('500.0 B');
    });
  });

  describe('classifySpace', () => {
    // Pure function — no I/O, deterministic. This is what the disk guards
    // (pre-flight + per-phase) rely on to decide warn vs hard-block.
    it('is ok when free meets the requirement', () => {
      const r = classifySpace(200, 100);
      expect(r.ok).toBe(true);
      expect(r.fatal).toBe(false);
      expect(r.message).toBe(null);
    });

    it('is ok at exactly the requirement boundary', () => {
      const r = classifySpace(100, 100);
      expect(r.ok).toBe(true);
    });

    it('warns (non-fatal) when short but above the fatal threshold', () => {
      // need 100, fatal at 50. 60 is short of need but above fatal line.
      const r = classifySpace(60, 100, 0.5);
      expect(r.ok).toBe(false);
      expect(r.fatal).toBe(false);
      expect(r.message).toMatch(/仅剩/);
      expect(r.message).not.toMatch(/严重不足/);
    });

    it('is fatal when free is below fatalThreshold of required', () => {
      // need 100, fatal at 50. 40 < 50 → fatal.
      const r = classifySpace(40, 100, 0.5);
      expect(r.ok).toBe(false);
      expect(r.fatal).toBe(true);
      expect(r.message).toMatch(/严重不足/);
    });

    it('respects a custom fatal threshold', () => {
      // Strict: block unless at least 90% available.
      expect(classifySpace(85, 100, 0.9).fatal).toBe(true);
      expect(classifySpace(95, 100, 0.9).fatal).toBe(false);
    });
  });
});
