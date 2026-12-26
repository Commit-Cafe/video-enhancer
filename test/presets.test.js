import { describe, it, expect } from 'vitest';
import {
  buildQualityPresets,
  buildFrameRatePresets,
  resolveParams,
} from '../electron/services/presets.js';

describe('presets', () => {
  describe('buildQualityPresets', () => {
    it('returns a map keyed by known preset ids', () => {
      const p = buildQualityPresets(1920, 1080);
      expect(p).toHaveProperty('1080p-to-4k');
      expect(p).toHaveProperty('1080p-to-1440p');
      expect(p).toHaveProperty('720p-to-1080p');
      expect(p).toHaveProperty('bitrate-30');
      expect(p).toHaveProperty('bitrate-50');
      expect(p).toHaveProperty('bitrate-100');
      expect(p).toHaveProperty('hdr');
    });

    it('resolution-target presets are independent of source size', () => {
      const a = buildQualityPresets(1920, 1080);
      const b = buildQualityPresets(1280, 720);
      expect(a['1080p-to-4k'].targetWidth).toBe(3840);
      expect(a['1080p-to-4k'].targetHeight).toBe(2160);
      expect(b['1080p-to-4k'].targetWidth).toBe(3840);
      expect(b['1080p-to-4k'].targetHeight).toBe(2160);
    });

    it('bitrate-only presets follow the source resolution', () => {
      const p = buildQualityPresets(1920, 1080);
      expect(p['bitrate-30'].targetWidth).toBe(1920);
      expect(p['bitrate-30'].targetHeight).toBe(1080);
      expect(p['bitrate-30'].bitrateMultiplier).toBeCloseTo(1.3);
      expect(p['bitrate-50'].bitrateMultiplier).toBeCloseTo(1.5);
      expect(p['bitrate-100'].bitrateMultiplier).toBeCloseTo(2.0);
    });

    it('hdr preset carries the hdr flag', () => {
      const p = buildQualityPresets(1920, 1080);
      expect(p.hdr.hdr).toBe(true);
      expect(p['bitrate-30'].hdr).toBeUndefined();
    });
  });

  describe('buildFrameRatePresets', () => {
    it('returns the canonical fps map', () => {
      const p = buildFrameRatePresets(24);
      expect(p['30-to-60'].targetFps).toBe(60);
      expect(p['24-to-60'].targetFps).toBe(60);
      expect(p['30-to-120'].targetFps).toBe(120);
      expect(p['24-to-48'].targetFps).toBe(48);
    });

    it('no-change fallback uses the source fps', () => {
      expect(buildFrameRatePresets(24)['no-change'].targetFps).toBe(24);
      expect(buildFrameRatePresets(60)['no-change'].targetFps).toBe(60);
    });
  });

  describe('resolveParams', () => {
    const baseTask = {
      width: 1920, height: 1080, fps: 30, duration: 60,
      qualityPreset: '1080p-to-4k', frameRatePreset: '30-to-60',
    };

    it('echoes source fields and merges preset fields', () => {
      const r = resolveParams(baseTask);
      expect(r.sourceWidth).toBe(1920);
      expect(r.sourceHeight).toBe(1080);
      expect(r.sourceFps).toBe(30);
      expect(r.sourceDuration).toBe(60);
      expect(r.qualityPreset.targetWidth).toBe(3840);
      expect(r.frameRatePreset.targetFps).toBe(60);
    });

    it('flattens target fields for legacy call sites', () => {
      // The timeEstimator historically consumed params.targetWidth etc.
      // resolveParams keeps that contract alive.
      const r = resolveParams(baseTask);
      expect(r.targetWidth).toBe(3840);
      expect(r.targetHeight).toBe(2160);
      expect(r.targetFps).toBe(60);
    });

    it('falls back to no-change for unknown quality ids', () => {
      // Unknown quality ids resolve to "no-change" (keep source resolution)
      // rather than a destructive 4K upscale. This is the safe default:
      // a bad IPC payload should never silently trigger an expensive upscale.
      const r = resolveParams({ ...baseTask, qualityPreset: 'no-such-thing' });
      expect(r.qualityPreset).toEqual(
        resolveParams({ ...baseTask, qualityPreset: 'no-change' }).qualityPreset
      );
    });

    it('falls back to no-change for unknown fps ids', () => {
      const r = resolveParams({ ...baseTask, frameRatePreset: 'gibberish' });
      expect(r.frameRatePreset.targetFps).toBe(baseTask.fps);
    });

    it('unknown preset does not crash on garbage input', () => {
      // Realistic worst case: a renderer bug sends an object missing the
      // preset ids entirely. resolveParams should still produce a usable
      // object instead of throwing.
      const r = resolveParams({ width: 1280, height: 720, fps: 24, duration: 10 });
      expect(r.targetWidth).toBe(1280); // no-change fallback (keep source)
      expect(r.targetFps).toBe(24);     // no-change fallback
    });
  });
});
