import React from 'react';
import { getElectronAPI } from '../lib/electron.js';

export default function EnvStatus({ env, checking }) {
  if (checking) {
    return (
      <div className="env-status env-checking">
        <span className="spinner" />
        正在检测运行环境...
      </div>
    );
  }

  if (!env) {
    return (
      <div className="env-status env-error">
        环境检测失败，请检查应用配置
      </div>
    );
  }

  const items = [
    { label: 'FFmpeg', ok: env.ffmpeg, detail: env.ffmpegVersion },
    { label: 'NVIDIA GPU', ok: env.nvidiaGpu, detail: env.gpuName },
    { label: 'NVENC/NVDEC', ok: env.nvenc },
    { label: 'CUDA', ok: env.cuda },
    { label: 'Real-ESRGAN', ok: env.realEsrgan },
    { label: 'RIFE', ok: env.rife },
  ];

  const allOk = items.every((i) => i.ok);
  const someOk = items.some((i) => i.ok);

  return (
    <div className={`env-status ${allOk ? 'env-ok' : someOk ? 'env-warn' : 'env-error'}`}>
      <div className="env-items">
        {items.map((item) => (
          <span key={item.label} className={`env-item ${item.ok ? 'ok' : 'missing'}`}>
            <span className="env-dot">{item.ok ? '●' : '○'}</span>
            {item.label}
            {item.detail && <span className="env-detail">{item.detail}</span>}
          </span>
        ))}
      </div>
      {!allOk && (
        <div className="env-hint">
          部分组件缺失。请将 FFmpeg、Real-ESRGAN、RIFE 可执行文件放入 resources/bin/ 目录。
          <a
            href="#"
            className="env-link"
            onClick={(e) => {
              e.preventDefault();
              getElectronAPI().openExternal('https://github.com/xinntao/Real-ESRGAN');
            }}
          >
            下载 Real-ESRGAN
          </a>
          <a
            href="#"
            className="env-link"
            onClick={(e) => {
              e.preventDefault();
              getElectronAPI().openExternal('https://github.com/nihui/rife-ncnn-vulkan');
            }}
          >
            下载 RIFE
          </a>
        </div>
      )}
    </div>
  );
}
