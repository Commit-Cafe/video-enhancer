import { describe, it, expect } from 'vitest';
import TaskQueue from '../electron/services/taskQueue.js';

function freshQueue() {
  // _humanizeError is pure, but it's a method on TaskQueue.
  // Pass empty service stubs since we never exercise the pipeline.
  return new TaskQueue({
    ffmpegService: {},
    realEsrganService: {},
    rifeService: {},
    timeEstimator: {},
  });
}

describe('TaskQueue._humanizeError', () => {
  it('translates ENOENT into a "binary missing" hint', () => {
    const q = freshQueue();
    const msg = q._humanizeError(new Error('spawn realesrgan ENOENT'), 'upscale');
    expect(msg).toMatch(/超分/);
    expect(msg).toMatch(/找不到可执行文件/);
    expect(msg).toMatch(/check-env/);
  });

  it('translates "Failed to start" wrappers (e.g. spawn ENOENT caught upstream)', () => {
    const q = freshQueue();
    const msg = q._humanizeError(
      new Error('Failed to start FFmpeg: spawn EINVAL'), 'decode',
    );
    expect(msg).toMatch(/解码/);
    expect(msg).toMatch(/找不到可执行文件/);
  });

  it('translates model-missing errors with the right tool name', () => {
    const q = freshQueue();
    const a = q._humanizeError(
      new Error('realesrgan model not found: x4plus.bin'), 'upscale',
    );
    expect(a).toMatch(/Real-ESRGAN/);

    const b = q._humanizeError(
      new Error('model missing: rife-v4.6'), 'interpolate',
    );
    expect(b).toMatch(/RIFE/);
  });

  it('translates Vulkan OOM hints into "free VRAM" advice', () => {
    const q = freshQueue();
    const msg = q._humanizeError(new Error('Vulkan out of memory'), 'upscale');
    expect(msg).toMatch(/显存/);
    expect(msg).toMatch(/Vulkan/);
  });

  it('translates NVENC encoder-not-found into a "wrong ffmpeg build" hint', () => {
    const q = freshQueue();
    const msg = q._humanizeError(
      new Error('hevc_nvenc encoder not found'), 'encode',
    );
    expect(msg).toMatch(/NVENC/);
    // Should not be misclassified as binary-missing.
    expect(msg).not.toMatch(/找不到可执行文件/);
  });

  it('falls back to the last line of stderr for unknown errors', () => {
    const q = freshQueue();
    const raw = 'frame=120\nsomething else\nlast line of stderr';
    const msg = q._humanizeError(new Error(raw), 'decode');
    expect(msg).toMatch(/解码/);
    expect(msg).toMatch(/last line of stderr/);
  });

  it('caps fallback output length to keep the toast readable', () => {
    const q = freshQueue();
    const long = 'x'.repeat(2000);
    const msg = q._humanizeError(new Error(long), 'decode');
    // "解码失败：" is 5 chars, then up to 200 chars of payload.
    expect(msg.length).toBeLessThan(5 + 200 + 10);
  });

  it('orders rules so more specific patterns win over generic ones', () => {
    // Regression: a previous version matched "encoder not found" as ENOENT.
    // This test guards the rule order.
    const q = freshQueue();
    const a = q._humanizeError(new Error('h264_nvenc encoder not found'), 'encode');
    expect(a).toMatch(/NVENC/);

    const b = q._humanizeError(new Error('Vulkan out of memory'), 'encode');
    expect(b).toMatch(/显存/);
  });

  it('handles non-Error inputs without throwing', () => {
    const q = freshQueue();
    expect(() => q._humanizeError('just a string', 'decode')).not.toThrow();
    expect(() => q._humanizeError(null, 'decode')).not.toThrow();
    expect(() => q._humanizeError({ message: 'oops' }, 'decode')).not.toThrow();
  });
});
