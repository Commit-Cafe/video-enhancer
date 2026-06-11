import React from 'react';

export default function Header() {
  return (
    <header className="header">
      <div className="header-left">
        <h1 className="header-title">
          <span className="header-icon">🎬</span>
          VideoEnhancer
        </h1>
        <span className="header-subtitle">本地视频画质与帧率提升工具</span>
      </div>
      <div className="header-right">
        <span className="header-badge">NVIDIA RTX GPU 加速</span>
      </div>
    </header>
  );
}
