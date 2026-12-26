/**
 * Resolves the Electron IPC bridge.
 *
 * Renderer code never talks to `window.electronAPI` directly; it goes
 * through this helper so unit tests and SSR-style harnesses can inject
 * a stub without monkey-patching globals.
 *
 * The fallback below mirrors the real `preload.js` surface so that
 * accidentally rendering the app outside Electron (e.g. `vite preview`
 * for design review) degrades gracefully instead of throwing.
 */

const FALLBACK = {
  checkEnvironment: async () => ({
    ffmpeg: false, nvidiaGpu: false, nvenc: false, cuda: false,
    realEsrgan: false, rife: false,
  }),
  openVideoFiles: async () => [],
  openVideoFolder: async () => [],
  analyzeVideos: async () => [],
  estimateTime: async () => ({
    totalSeconds: 0, formatted: '-', taskCount: 0, estimates: [],
  }),
  startBatch: async () => ({ started: false }),
  cancelTask: async () => false,
  cancelAll: async () => false,
  pauseBatch: async () => false,
  resumeBatch: async () => false,
  openOutputDir: async () => null,
  getGpuStats: async () => ({}),
  openExternal: () => {},
  showItemInFolder: () => {},
  getPathForFile: () => '',
  confirmDialog: async () => true,
  getSettings: async () => ({
    qualityPreset: '', frameRatePreset: '', outputDir: '', subtitleEnabled: false,
  }),
  setSettings: async () => {},
  onTaskProgress: () => () => {},
  onTaskComplete: () => () => {},
  onTaskError: () => () => {},
  onBatchComplete: () => () => {},
  onTaskWarning: () => () => {},
};

export function getElectronAPI() {
  if (typeof window !== 'undefined' && window.electronAPI) {
    return window.electronAPI;
  }
  return FALLBACK;
}
