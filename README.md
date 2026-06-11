# VideoEnhancer

本地视频画质与帧率提升工具，基于 NVIDIA GPU（NVDEC + NVENC + Vulkan）加速。

流水线：`解帧(NVDEC) → 超分(Real-ESRGAN) → 插帧(RIFE) → 编码(NVENC) → 合成音轨`。

目标硬件校准：**RTX 4060 / 8GB VRAM**。其他 RTX 卡可跑，估算时长会偏差。

---

## 1. 快速开始

```powershell
# 一次性：安装依赖 + 准备 resources/bin 目录结构
npm install

# 启动开发模式（Vite + Electron 热更）
npm run dev

# 验证环境（FFmpeg、模型、GPU 是否齐全）
npm run check-env

# 打 portable exe（产物在 dist-app/）
npm run build:win
```

外部依赖必须放进 `resources/bin/`：

- `ffmpeg.exe` / `ffprobe.exe`（FFmpeg 6.0+，需带 NVENC/NVDEC）
- `realesrgan-ncnn-vulkan.exe` + `models/` 子目录
- `rife-ncnn-vulkan.exe` + `models/` 子目录
- NVIDIA 驱动 + `nvidia-smi` 在 PATH

详见 `scripts/check-env.js` 的检查项。

---

## 2. 目录结构

```
.
├── electron/                  # 主进程
│   ├── main.js                # 入口、窗口、IPC 路由
│   ├── preload.js             # contextBridge 暴露白名单 API
│   └── services/
│       ├── ffmpeg.js          # FFmpeg NVDEC 解帧 / NVENC 编码 / 音轨合成
│       ├── realEsrgan.js      # Real-ESRGAN 超分
│       ├── rife.js            # RIFE 帧率插值
│       ├── taskQueue.js       # 批量任务调度（串行）
│       ├── timeEstimator.js   # 处理时长预估
│       ├── videoAnalyzer.js   # ffprobe 元数据分析
│       └── gpuMonitor.js      # nvidia-smi 实时状态
├── src/                       # 渲染进程（React）
│   ├── App.jsx                # 顶层组合
│   ├── components/            # 8 个 UI 组件
│   ├── utils/format.js        # 文案 / 预设定义
│   └── styles/App.css         # 单文件样式
├── resources/bin/             # 外部二进制 + 模型（构建时打包）
├── scripts/
│   ├── check-env.js           # 环境自检
│   └── setup.bat              # 一键引导（Windows）
├── dist/                      # Vite 产物（git 忽略）
└── dist-app/                  # electron-builder 产物（git 忽略）
```

---

## 3. 预设体系

### 画质提升（`qualityPreset`）

| id | 名称 | 行为 |
|---|---|---|
| `1080p-to-4k` | 1080P → 4K 超分 | Real-ESRGAN x4 |
| `1080p-to-1440p` | 1080P → 2K 超分 | Real-ESRGAN x2 |
| `720p-to-1080p` | 720P → 1080P 超分 | Real-ESRGAN x2 |
| `bitrate-30/50/100` | 码率 +30/50/100% | 仅重新编码，不超分 |
| `hdr` | HDR 转换 | 仅打 HDR metadata（**非真 HDR**） |

### 帧率提升（`frameRatePreset`）

| id | 名称 | 行为 |
|---|---|---|
| `24-to-48` | 24fps → 48fps | RIFE 1 pass |
| `30-to-60` | 30fps → 60fps | RIFE 1 pass |
| `24-to-60` | 24fps → 60fps | RIFE 2 pass 后按 60fps 截帧 |
| `30-to-120` | 30fps → 120fps | RIFE 2 pass |
| `no-change` | 不调整 | 跳过插值阶段 |

预设的展示列表（带 UI 卡片）在 `src/utils/format.js` 的 `getQualityPresets` / `getFrameRatePresets`，**会根据源视频分辨率动态过滤**。流水线用的真值（目标分辨率、bitrate 倍数、HDR 标志）在 `electron/services/taskQueue.js` 的 `_resolveParams` 和 `electron/services/timeEstimator.js` 的 `_resolvePresetParams` **两份都要同步改**。

---

## 4. IPC 协议（主进程 ↔ 渲染进程）

`electron/preload.js` 通过 `contextBridge` 暴露 `window.electronAPI`：

| 方法 | 用途 |
|---|---|
| `checkEnvironment()` | 启动时环境自检（FFmpeg / GPU / 模型） |
| `openVideoFiles()` | 弹原生文件选择框，返回路径数组 |
| `analyzeVideos(paths)` | 用 ffprobe 解析每个视频的元数据 |
| `openOutputDir()` | 选输出目录 |
| `estimateTime(tasks)` | 预估总时长 |
| `startBatch(tasks)` | 启动批量处理 |
| `cancelTask(id)` / `cancelAll()` | 取消任务（**会 kill 当前子进程**） |
| `getGpuStats()` | 实时 GPU 状态 |
| `getPathForFile(file)` | 把拖拽的 File 转成绝对路径（Electron 32+ 兼容） |
| `onTaskProgress` / `onTaskComplete` / `onTaskError` / `onBatchComplete` | 主进程事件订阅 |

事件返回的 unsubscribe 函数会在 React 组件 unmount 时调用。

---

## 5. 处理流程（一个任务的生命周期）

1. `decode` — FFmpeg 用 `cuda` hwaccel 把视频解成 PNG 序列，落在 `%TEMP%/video-enhancer/<taskId>/frames/`
2. `upscale` — Real-ESRGAN 处理帧，落在 `upscaled/`
3. `interpolate` — RIFE 多 pass 插值，落在 `interpolated/`（不需要插值时跳过）
4. `encode` — FFmpeg 用 `h264_nvenc` 把帧序列压成 `*_raw.<ext>`
5. `mux` — 从原视频抽音轨合进 `*_raw.<ext>`，输出最终 `<name>_<preset>_<preset>.<ext>` 到用户指定目录
6. 清理临时目录

每阶段结束都检查 `task.status === 'cancelled'`，若已取消立即停。

---

## 6. 已知限制

- **任务串行**：单任务独占 GPU；多视频只能一个一个跑（VRAM 8G 不够并发）
- **帧中间格式是 PNG**：4K 1 小时视频临时文件 ~80-150GB；用 JPG 或管道化能省一半以上磁盘与 I/O 时间
- **"HDR 转换"只打 metadata**：未做 tone mapping，输出文件的像素范围还是 SDR
- **取消语义有阶段延迟**：当前子进程被 kill 后才会真正停下
- **`MAX_DURATION_MINUTES = 30`** 在 `electron/services/videoAnalyzer.js` 写死

---

## 7. 改动记录

### 待办（改进路线）

- [ ] 错误消息友好化（把 stderr 末尾 500 字符翻译成"显卡驱动过旧"等）
- [ ] 处理前磁盘空间预检
- [ ] App.jsx 拆 hooks（`useTaskQueue` / `useVideoImport` / `useEnvironment`）
- [ ] 抽出共享 preset 表（消除 `taskQueue` 与 `timeEstimator` 的重复定义）
- [ ] 上 TypeScript
- [ ] 加 ESLint / Prettier / 单测
