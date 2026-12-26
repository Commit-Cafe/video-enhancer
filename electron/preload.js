const { contextBridge, ipcRenderer, shell, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // File dialogs
  openVideoFiles: () => ipcRenderer.invoke('dialog:openFiles'),
  openVideoFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  openOutputDir: () => ipcRenderer.invoke('dialog:openOutputDir'),

  // Video analysis
  analyzeVideos: (filePaths) => ipcRenderer.invoke('video:analyze', filePaths),

  // Task management
  estimateTime: (tasks) => ipcRenderer.invoke('task:estimate', tasks),
  startBatch: (tasks) => ipcRenderer.invoke('task:startBatch', tasks),
  cancelTask: (taskId) => ipcRenderer.invoke('task:cancel', taskId),
  cancelAll: () => ipcRenderer.invoke('task:cancelAll'),
  pauseBatch: () => ipcRenderer.invoke('task:pause'),
  resumeBatch: () => ipcRenderer.invoke('task:resume'),

  // GPU
  getGpuStats: () => ipcRenderer.invoke('gpu:stats'),

  // Environment check
  checkEnvironment: () => ipcRenderer.invoke('env:check'),

  // Persisted settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  // Open external URL safely
  openExternal: (url) => shell.openExternal(url),

  // Reveal a file in the OS file manager (Explorer on Windows). Used by the
  // task-complete card's "open folder" button.
  showItemInFolder: (filePath) => shell.showItemInFolder(filePath),

  // Confirmation dialog
  confirmDialog: (options) => ipcRenderer.invoke('dialog:confirm', options),

  // Resolve a dragged File to its absolute path.
  // Pre-Electron 32 the renderer can read File.path directly;
  // Electron 32+ removed that property, so callers should always
  // go through this helper (which falls back to file.path when present).
  getPathForFile: (file) => {
    if (file && typeof file.path === 'string' && file.path) {
      return file.path;
    }
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      try { return webUtils.getPathForFile(file); } catch (_) { return ''; }
    }
    return '';
  },

  // Event listeners
  onTaskProgress: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('task:progress', handler);
    return () => ipcRenderer.removeListener('task:progress', handler);
  },
  onTaskComplete: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('task:complete', handler);
    return () => ipcRenderer.removeListener('task:complete', handler);
  },
  onTaskError: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('task:error', handler);
    return () => ipcRenderer.removeListener('task:error', handler);
  },
  onBatchComplete: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('task:batchComplete', handler);
    return () => ipcRenderer.removeListener('task:batchComplete', handler);
  },
  onTaskWarning: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('task:warning', handler);
    return () => ipcRenderer.removeListener('task:warning', handler);
  },
});
