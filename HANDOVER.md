# VideoEnhancer 项目交接文档

## 一、项目定位

本地视频画质与帧率提升桌面工具。面向拥有 NVIDIA RTX 显卡的用户（基准测试基于 RTX 4060 8GB）。

技术栈：**Electron 28 + React 18 + Vite 5**，无 TypeScript，纯 JavaScript。

UI 语言：**简体中文**。

---

## 二、核心处理流水线

每个视频依次执行 5 个阶段（按需跳过）：

```
解码(FFmpeg NVDEC) → 超分(Real-ESRGAN) → 插帧(RIFE) → 编码(FFmpeg NVENC) → 合成音轨
```

| 阶段 | 外部工具 | 跳过条件 |
|------|---------|---------|
| 解码 | ffmpeg.exe | 不跳过 |
| 超分 | realesrgan-ncnn-vulkan.exe | 码率提升/HDR预设（目标分辨率=源分辨率） |
| 插帧 | rife-ncnn-vulkan.exe | 帧率不变预设 |
| 编码 | ffmpeg.exe | 不跳过 |
| 合成音轨 | ffmpeg.exe | 不跳过 |

帧以 PNG 格式存放在 `%TEMP%\video-enhancer\<taskId>\` 下，处理完毕后自动删除。

---

## 三、目录结构

```
video-enhancer/
├── index.html                          # Vite HTML 入口
├── package.json                        # main 指向 electron/main.js
├── vite.config.js                      # React 插件, @ 别名, base: "./"
├── vitest.config.js                    # happy-dom, test/**/*.test.js
│
├── electron/                           # === 主进程 ===
│   ├── main.js                         # 窗口创建, IPC 注册, 服务初始化
│   ├── preload.js                      # contextBridge 暴露 17 个方法 + 5 个事件订阅
│   └── services/
│       ├── presets.js                  # 预设定义（唯一数据源）, resolveParams()
│       ├── taskQueue.js                # 任务队列, 5 阶段流水线, 进度管理, 错误翻译
│       ├── ffmpeg.js                   # FFmpeg 封装: 解码/编码/合成音轨
│       ├── realEsrgan.js               # Real-ESRGAN 封装, 模型选择, 进度解析
│       ├── rife.js                     # RIFE 封装, 多遍插帧
│       ├── timeEstimator.js            # 处理时间估算（基于 RTX 4060 基准）
│       ├── videoAnalyzer.js            # ffprobe 视频元数据提取
│       ├── gpuMonitor.js               # nvidia-smi GPU 状态查询
│       ├── diskSpace.js                # 磁盘空间预检（PowerShell/df）
│       └── settings.js                 # 用户设置持久化（userData/settings.json）
│
├── src/                                # === 渲染进程（React）===
│   ├── main.jsx                        # ReactDOM 入口
│   ├── App.jsx                         # 根组件, 状态管理, 设置持久化
│   ├── lib/electron.js                 # IPC 桥接, 含测试/预览 fallback stub
│   ├── hooks/
│   │   ├── useEnvironment.js           # 启动时环境检测
│   │   ├── useVideoImport.js           # 视频列表管理（对话框+拖拽）
│   │   └── useTaskQueue.js             # 任务生命周期, 时间估算
│   ├── components/                     # 7 个 UI 组件（纯展示）
│   ├── utils/format.js                 # 格式化函数 + 前端预设展示定义
│   └── styles/App.css                  # 暗色主题 CSS（~920行）
│
├── test/                               # === Vitest 单元测试（39个）===
│   ├── presets.test.js                 # 11 个测试
│   ├── timeEstimator.test.js           # 7 个测试
│   ├── humanizeError.test.js           # 9 个测试
│   ├── diskSpace.test.js               # 6 个测试
│   └── settings.test.js                # 6 个测试
│
├── scripts/
│   ├── setup.bat                       # npm install + check-env
│   └── check-env.js                    # 验证 FFmpeg/GPU/模型可用性
│
└── resources/bin/                      # === 外部二进制 + AI 模型 ===
    ├── realesrgan-ncnn-vulkan.exe       # 超分工具（已有）
    ├── rife-ncnn-vulkan.exe            # 插帧工具（已有）
    ├── vcomp140.dll                    # VC++ 运行时
    ├── models/                         # AI 模型文件
    │   ├── realesrgan-x4plus/          # 通用 4x 超分
    │   ├── realesrgan-x4plus-anime/    # 动漫 4x 超分
    │   ├── realesr-animevideov3-x{2,3,4}/  # 动漫视频超分
    │   └── rife-v4.6/                  # RIFE v4.6（默认使用的模型）
    ├── ffmpeg.exe                      # 【缺失】需用户自行放入
    └── ffprobe.exe                     # 【缺失】需用户自行放入
```

---

## 四、关键数据流

### IPC 通道一览

| 通道 | 方向 | 用途 |
|------|------|------|
| `dialog:openFiles` | R→M | 打开文件选择对话框 |
| `dialog:openOutputDir` | R→M | 选择输出目录 |
| `video:analyze` | R→M | 分析视频元数据 |
| `task:estimate` | R→M | 估算处理时间 |
| `task:startBatch` | R→M | 启动批处理 |
| `task:cancel` / `task:cancelAll` | R→M | 取消任务 |
| `gpu:stats` | R→M | 获取 GPU 状态 |
| `env:check` | R→M | 环境检测 |
| `settings:get` / `settings:set` | R→M | 用户设置读写 |
| `task:progress` | M→R | 任务进度推送 |
| `task:complete` | M→R | 单任务完成 |
| `task:error` | M→R | 单任务错误 |
| `task:batchComplete` | M→R | 整批完成 |
| `task:warning` | M→R | 磁盘空间不足预警 |

### 预设系统

`presets.js` 是预设的**唯一数据源**，主进程 `taskQueue` 和 `timeEstimator` 都从这里读取。

渲染进程的 `utils/format.js` 有独立的展示用预设定义（含图标、描述文字），用于 UI 渲染，不影响处理逻辑。

### 进度条机制

`taskQueue._calculateProgressBounds(needsUpscale, needsInterpolate)` 根据实际执行的阶段动态计算进度区间。每个阶段有固定时间权重（decode=10, upscale=45, interpolate=20, encode=20, mux=5），跳过的阶段权重为 0，剩余阶段按比例填满 0→100%。

进度更新有两个来源：
1. **stderr 进度解析**（主）：解析子进程输出的 `[N/M]` 或 `frame=N` 格式
2. **文件计数轮询**（备用）：每 2 秒扫描输出目录的 PNG 文件数

---

## 五、开发与构建

```bash
# 开发（启动 Vite + Electron）
npm run dev

# 构建 portable exe
npm run build:win
# 输出到 dist-app7\VideoEnhancer 1.0.0.exe

# 测试
npm test

# 环境检查
npm run check-env
```

### Dev 模式说明

`electron/main.js` 中 `isDev = !app.isPackaged`：
- `isDev=true`：加载 `http://localhost:5173`（Vite 开发服务器），自动打开 DevTools
- `isDev=false`：加载 `dist/index.html`

---

## 六、已完成的修复记录

| # | 问题 | 修复内容 | 涉及文件 |
|---|------|---------|---------|
| 1 | dev 模式无法运行 | `isDev` 时加载 Vite 服务器而非 dist/ | `electron/main.js` |
| 2 | 码率/HDR 预设执行了不必要的超分 | `getScaleFactor` 返回 1 表示无需超分；`taskQueue` 跳过阶段 2 | `realEsrgan.js`, `taskQueue.js` |
| 3 | 事件监听器泄漏 | 每次 `startBatch` 前先 `removeAllListeners` | `electron/main.js` |
| 4 | 组件绕过 IPC 抽象层 | `VideoUploader`/`EnvStatus` 改用 `getElectronAPI()` | 两个 JSX 文件 |
| 5 | 递归 `_processNext` 未 await | 改为 while 循环 | `taskQueue.js` |
| 6 | 输出目录可能不存在 | 批处理前自动创建 | `electron/main.js` |
| 7 | 进度条跳跃/卡住 | 动态进度边界 + 插帧轮询扫描中间目录 | `taskQueue.js` |

---

## 七、已知问题与待办

### 需要确认的问题

1. **ffmpeg.exe / ffprobe.exe 缺失**：项目中没有这两个文件，用户需自行下载带 NVENC 支持的 FFmpeg 6.0+ 放入 `resources/bin/`。`check-env.js` 会检测但不自动下载。
2. **RIFE 默认模型硬编码为 rife-v4.6**（`rife.js` 第 111 行），未根据分辨率自适应选择模型。这个地方我也不是很清楚哪个模型在什么场景下最优，需用户甄别。
3. **Real-ESRGAN 的 `getModelName` 方法**（`realEsrgan.js` 第 78 行）有 `isAnime` 参数但始终传 `false`，未接入 UI。

### 可能的改进方向

| 优先级 | 方向 | 说明 |
|--------|------|------|
| 高 | 编码器可选 HEVC | 当前硬编码 h264_nvenc，4K 视频用 HEVC 更省空间 |
| 高 | 完成任务后自动打开输出目录 | 需加 IPC 通道 `shell.showItemInFolder` |
| 中 | 拖拽上传的视频路径解析 | Electron 32+ 移除了 `File.path`，已通过 `webUtils.getPathForFile` 兼容 |
| 中 | 处理暂停/恢复 | 当前仅支持取消，不支持暂停 |
| 中 | GPU 实时监控面板 | `gpuMonitor` 已实现，UI 仅在环境检测时调用一次 |
| 低 | 日志系统 | 当前只有 `console.error`，生产环境无日志 |
| 低 | 多语言 | 当前全部硬编码中文 |

### 测试覆盖情况

- 有覆盖：`presets`, `timeEstimator`, `humanizeError`, `diskSpace`, `settings`（共 39 个测试）
- 无覆盖：前端组件、IPC 通道、`ffmpeg.js`、`realEsrgan.js`、`rife.js`、`videoAnalyzer.js`、`gpuMonitor.js`

---

## 八、外部依赖

| 依赖 | 用途 | 来源 |
|------|------|------|
| FFmpeg 6.0+ (带 NVENC) | 视频 解码/编码/合成 | https://ffmpeg.org — 需用户自行下载 |
| realesrgan-ncnn-vulkan | GPU 超分 | https://github.com/xinntao/Real-ESRGAN — 已内含 |
| rife-ncnn-vulkan | GPU 插帧 | https://github.com/nihui/rife-ncnn-vulkan — 已内含 |
| NVIDIA 驱动 + CUDA | GPU 加速 | 系统安装 |

---

## 九、二进制/模型文件查找逻辑

所有 service 文件（`ffmpeg.js`, `realEsrgan.js`, `rife.js`, `videoAnalyzer.js`）使用相同的查找策略：

```
1. process.resourcesPath/bin/<exe>    ← 打包后位置（electron-builder extraResources）
2. <project>/resources/bin/<exe>      ← 开发时位置
3. 系统PATH                           ← fallback
```

模型目录同理，查找 `models/` 子目录。
