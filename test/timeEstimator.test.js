import { describe, it, expect } from 'vitest';
import TimeEstimator from '../electron/services/timeEstimator.js';

describe('TimeEstimator', () => {
  const est = new TimeEstimator();

  describe('estimateTask', () => {
    it('returns a positive total for a typical 1080p→4K 30→60 task', () => {
      const r = est.estimateTask({
        width: 1920, height: 1080, fps: 30, duration: 60,
        qualityPreset: '1080p-to-4k', frameRatePreset: '30-to-60',
      });
      expect(r.totalSeconds).toBeGreaterThan(0);
      expect(r.totalSeconds).toBeLessThan(60 * 60); // sane upper bound: < 1hr for a 1min clip
      expect(r.breakdown).toHaveProperty('decode');
      expect(r.breakdown).toHaveProperty('upscale');
      expect(r.breakdown).toHaveProperty('interpolate');
      expect(r.breakdown).toHaveProperty('encode');
      expect(r.breakdown).toHaveProperty('mux');
    });

    it('skips upscale time for bitrate-only presets', () => {
      const r = est.estimateTask({
        width: 1920, height: 1080, fps: 30, duration: 60,
        qualityPreset: 'bitrate-30', frameRatePreset: 'no-change',
      });
      expect(r.breakdown.upscale).toBe(0);
    });

    it('skips interpolate time when target fps <= source fps', () => {
      const r = est.estimateTask({
        width: 1920, height: 1080, fps: 60, duration: 60,
        qualityPreset: '1080p-to-4k', frameRatePreset: 'no-change',
      });
      expect(r.breakdown.interpolate).toBe(0);
    });

    it('matches manual decode + encode + mux baseline for bitrate-only', () => {
      // For bitrate-30 / no-change on 1920x1080x30fps x 60s, upscale=0, interpolate=0.
      // decode = 60 * 0.5 = 30
      // encode = 60 * 0.35 = 21
      // mux    = 5
      // subtotal = 56
      // total   = 56 * 1.10 = 61.6 -> rounded 62
      const r = est.estimateTask({
        width: 1920, height: 1080, fps: 30, duration: 60,
        qualityPreset: 'bitrate-30', frameRatePreset: 'no-change',
      });
      expect(r.breakdown.decode).toBe(30);
      expect(r.breakdown.encode).toBe(21);
      expect(r.breakdown.mux).toBe(5);
      expect(r.totalSeconds).toBe(62);
    });

    it('formats time as expected', () => {
      const short = est.estimateTask({
        width: 1920, height: 1080, fps: 30, duration: 1,
        qualityPreset: 'bitrate-30', frameRatePreset: 'no-change',
      });
      // ~1.65s -> "2秒"
      expect(short.formatted).toMatch(/秒$/);

      const long = est.estimateTask({
        width: 1920, height: 1080, fps: 30, duration: 60 * 60,
        qualityPreset: '1080p-to-4k', frameRatePreset: '30-to-60',
      });
      // ~hours of work
      expect(long.formatted).toMatch(/小时|分/);
    });
  });

  describe('estimateBatch', () => {
    it('sums individual estimates', () => {
      const t1 = { id: 'a', width: 1920, height: 1080, fps: 30, duration: 60,
                   qualityPreset: 'bitrate-30', frameRatePreset: 'no-change' };
      const t2 = { id: 'b', width: 1280, height: 720, fps: 24, duration: 60,
                   qualityPreset: 'bitrate-30', frameRatePreset: 'no-change' };
      const single1 = est.estimateTask(t1).totalSeconds;
      const single2 = est.estimateTask(t2).totalSeconds;
      const batch = est.estimateBatch([t1, t2]);
      expect(batch.taskCount).toBe(2);
      expect(batch.totalSeconds).toBe(single1 + single2);
      expect(batch.estimates).toHaveLength(2);
      expect(batch.estimates[0].taskId).toBe('a');
      expect(batch.estimates[1].taskId).toBe('b');
    });

    it('handles empty batch gracefully', () => {
      const batch = est.estimateBatch([]);
      expect(batch.totalSeconds).toBe(0);
      expect(batch.taskCount).toBe(0);
      expect(batch.estimates).toEqual([]);
    });
  });
});
