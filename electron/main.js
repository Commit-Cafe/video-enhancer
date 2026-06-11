const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const VideoAnalyzer = require('./services/videoAnalyzer');
const FFmpegService = require('./services/ffmpeg');
const RealEsrganService = require('./services/realEsrgan');
const RifeService = require('./services/rife');
const TaskQueue = require('./services/taskQueue');
const TimeEstimator = require('./services/timeEstimator');
const SubtitleService = require('./services/subtitleService');
const GpuMonitor = require('./services/gpuMonitor');
const { checkDiskSpace, estimateTempBytes } = require('./services/diskSpace');
const { resolveParams } = require('./services/presets');
const { VIDEO_EXTENSIONS } = require('./services/constants');
const { Settings } = require('./services/settings');

let mainWindow = null;
let taskQueue = null;
let gpuMonitor = null;
let settings = null;

const isDev = app ? !app.isPackaged : true;

/**
 * Pick a sensible default folder for native open dialogs.
 * Walks a small list of well-known candidates; first one that exists wins.
 * Centralised here so we don't sprinkle personal paths around the codebase.
 */
function pickDefaultDialogPath() {
  const candidates = [
    app.getPath('videos'),
    app.getPath('downloads'),
    app.getPath('home'),
    process.env.USERPROFILE,
    os.homedir(),
  ];
  for (const p of candidates) {
    if (!p) continue;
    try {
      if (fs.existsSync(p)) return p;
    } catch (_) { /* unreadable / gone */ }
  }
  return undefined;
}

function createWindow() {
  const { screen } = require('electron');
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize;

  mainWindow = new BrowserWindow({
    width: Math.min(1400, screenWidth - 100),
    height: Math.min(900, screenHeight - 100),
    minWidth: 900,
    minHeight: 600,
    title: 'VideoEnhancer - 视频画质与帧率提升工具',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: true,
    autoHideMenuBar: true,
    center: true,
  });

  // Log any loading errors to console
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDesc) => {
    console.error('Page load failed:', errorCode, errorDesc);
  });

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function initServices() {
  const videoAnalyzer = new VideoAnalyzer();
  const ffmpegService = new FFmpegService();
  const realEsrganService = new RealEsrganService();
  const rifeService = new RifeService();
  const timeEstimator = new TimeEstimator();
  const subtitleService = new SubtitleService();

  taskQueue = new TaskQueue({
    ffmpegService,
    realEsrganService,
    rifeService,
    subtitleService,
    timeEstimator,
  });

  gpuMonitor = new GpuMonitor();

  // Persisted user settings: quality preset, frame-rate preset, output dir.
  // Stored in userData so it survives app updates but never lands in the
  // project tree. Initial load is sync because we want the renderer's
  // first IPC call to see a populated cache.
  settings = new Settings(path.join(app.getPath('userData'), 'settings.json'));
  settings.load();

  // --- IPC Handlers ---

  // Open file dialog for video import
  ipcMain.handle('dialog:openFiles', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      defaultPath: pickDefaultDialogPath(),
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Video Files',
          extensions: VIDEO_EXTENSIONS,
        },
        {
          name: 'All Files',
          extensions: ['*'],
        },
      ],
    });
    if (result.canceled) return [];
    return result.filePaths;
  });

  // Open folder dialog for batch video import
  ipcMain.handle('dialog:openFolder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      defaultPath: pickDefaultDialogPath(),
      properties: ['openDirectory'],
      title: '选择包含视频的文件夹',
    });
    if (result.canceled) return [];
    // Scan the selected directory for video files (non-recursive)
    const dir = result.filePaths[0];
    try {
      const videoExts = new Set(VIDEO_EXTENSIONS);
      const entries = fs.readdirSync(dir);
      return entries
        .filter((f) => videoExts.has(path.extname(f).toLowerCase().replace('.', '')))
        .map((f) => path.join(dir, f));
    } catch (_) {
      return [];
    }
  });

  // Analyze video metadata
  ipcMain.handle('video:analyze', async (_event, filePaths) => {
    const results = [];
    for (const fp of filePaths) {
      try {
        const info = await videoAnalyzer.analyze(fp);
        results.push(info);
      } catch (err) {
        results.push({
          filePath: fp,
          fileName: path.basename(fp),
          fileSize: 0,
          duration: 0,
          width: 0,
          height: 0,
          fps: 0,
          codec: '',
          isValid: false,
          errors: [err.message],
        });
      }
    }
    return results;
  });

  // Estimate processing time
  ipcMain.handle('task:estimate', async (_event, tasks) => {
    return timeEstimator.estimateBatch(tasks);
  });

  // Start batch processing
  ipcMain.handle('task:startBatch', async (_event, tasks) => {
    // --- Pre-flight: best-effort disk space check ---
    // We sum estimated temp bytes for every task and compare against
    // the free space on the output drive. The result is sent to the
    // renderer as a non-fatal warning so the user can abort before
    // a 4K upscale fills their C: drive.
    try {
      let totalBytes = 0;
      for (const t of tasks) {
        const p = resolveParams(t);
        totalBytes += estimateTempBytes({
          sourceWidth: p.sourceWidth,
          sourceHeight: p.sourceHeight,
          sourceFps: p.sourceFps,
          sourceDuration: p.sourceDuration,
          targetWidth: p.targetWidth,
          targetHeight: p.targetHeight,
          targetFps: p.targetFps,
        });
      }
      // Output dir comes from the first task; all tasks in a batch
      // share the same outputDir (App.jsx enforces this).
      const outDir = (tasks[0] && tasks[0].outputDir) || os.tmpdir();
      // Ensure the output directory exists before we start processing.
      try {
        if (!fs.existsSync(outDir)) {
          fs.mkdirSync(outDir, { recursive: true });
        }
      } catch (_) { /* best effort */ }
      const check = await checkDiskSpace(outDir, totalBytes);
      if (!check.ok && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('task:warning', {
          kind: 'disk-space',
          message: check.message,
          freeBytes: check.freeBytes,
          requiredBytes: check.requiredBytes,
        });
      }
    } catch (_) { /* preflight is best-effort; never block the batch */ }

    // --- Pre-flight: VRAM check ---
    try {
      const gpuStats = await gpuMonitor.getStats();
      if (gpuStats.nvidiaAvailable) {
        const maxTargetWidth = Math.max(...tasks.map((t) => {
          const p = resolveParams(t);
          return p.targetWidth;
        }));
        const estimatedVramMB = maxTargetWidth >= 3840 ? 6000
                              : maxTargetWidth >= 2560 ? 4000
                              : 2000;
        if (gpuStats.vramFree < estimatedVramMB) {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('task:warning', {
              kind: 'vram',
              message: `显存可能不足：当前可用 ${gpuStats.vramFree}MB，估算需要约 ${estimatedVramMB}MB。处理可能失败或极慢。`,
              vramFreeMB: gpuStats.vramFree,
              estimatedMB: estimatedVramMB,
            });
          }
        }
      }
    } catch (_) { /* VRAM preflight is best-effort; never block the batch */ }

    // Set up progress forwarding — remove any previous listeners first to
    // avoid accumulation across repeated batch starts.
    taskQueue.removeAllListeners('progress');
    taskQueue.removeAllListeners('complete');
    taskQueue.removeAllListeners('error');
    taskQueue.removeAllListeners('batchComplete');

    taskQueue.on('progress', (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('task:progress', data);
      }
    });
    taskQueue.on('complete', (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('task:complete', data);
      }
    });
    taskQueue.on('error', (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('task:error', data);
      }
    });
    taskQueue.on('batchComplete', (data) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('task:batchComplete', data);
      }
    });

    const started = taskQueue.startBatch(tasks);
    return { started, taskCount: started ? tasks.length : 0 };
  });

  // Cancel a single task
  ipcMain.handle('task:cancel', async (_event, taskId) => {
    return taskQueue.cancelTask(taskId);
  });

  // Cancel all tasks
  ipcMain.handle('task:cancelAll', async () => {
    return taskQueue.cancelAll();
  });

  // Pause current batch
  ipcMain.handle('task:pause', async () => {
    return taskQueue.pause();
  });

  // Resume paused batch
  ipcMain.handle('task:resume', async () => {
    return taskQueue.resume();
  });

  // Confirmation dialog (for destructive actions)
  ipcMain.handle('dialog:confirm', async (_event, options) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: options.title || '确认操作',
      message: options.message || '确定要执行此操作吗？',
      buttons: ['取消', '确定'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return result.response === 1;
  });

  // Get GPU stats
  ipcMain.handle('gpu:stats', async () => {
    return gpuMonitor.getStats();
  });

  // Persisted settings (quality preset, frame-rate preset, output dir)
  ipcMain.handle('settings:get', async () => {
    return settings.getAll();
  });
  ipcMain.handle('settings:set', async (_event, patch) => {
    if (!patch || typeof patch !== 'object') return settings.getAll();
    return settings.set(patch);
  });

  // Check environment (FFmpeg, models, GPU)
  ipcMain.handle('env:check', async () => {
    const env = {
      ffmpeg: false,
      ffmpegVersion: null,
      nvidiaGpu: false,
      gpuName: null,
      nvenc: false,
      realEsrgan: false,
      rife: false,
      cuda: false,
    };

    try {
      const ffmpegInfo = await ffmpegService.checkAvailable();
      env.ffmpeg = ffmpegInfo.available;
      env.ffmpegVersion = ffmpegInfo.version;
    } catch (_) {}

    try {
      const gpuInfo = await gpuMonitor.getStats();
      env.nvidiaGpu = gpuInfo.nvidiaAvailable;
      env.gpuName = gpuInfo.gpuName;
      env.nvenc = gpuInfo.nvencAvailable;
      env.cuda = gpuInfo.cudaAvailable;
    } catch (_) {}

    try {
      env.realEsrgan = await realEsrganService.checkAvailable();
    } catch (_) {}

    try {
      env.rife = await rifeService.checkAvailable();
    } catch (_) {}

    return env;
  });

  // Open output directory
  ipcMain.handle('dialog:openOutputDir', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      defaultPath: pickDefaultDialogPath(),
      properties: ['openDirectory'],
      title: '选择输出目录',
    });
    if (result.canceled) return null;
    return result.filePaths[0];
  });
}

app.whenReady().then(() => {
  initServices();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (taskQueue) {
    taskQueue.cancelAll();
  }
});
