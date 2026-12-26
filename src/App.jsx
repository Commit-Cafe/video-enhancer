import React, { useEffect, useRef, useState } from 'react';
import Header from './components/Header';
import EnvStatus from './components/EnvStatus';
import VideoUploader from './components/VideoUploader';
import VideoList from './components/VideoList';
import SettingsPanel from './components/SettingsPanel';
import TimeEstimate from './components/TimeEstimate';
import TaskQueue from './components/TaskQueue';
import OutputSettings from './components/OutputSettings';
import { useEnvironment } from './hooks/useEnvironment.js';
import { useVideoImport } from './hooks/useVideoImport.js';
import { useTaskQueue } from './hooks/useTaskQueue.js';
import { getElectronAPI } from './lib/electron.js';
import { formatTimeEstimate } from './utils/format';

export default function App() {
  const { envStatus, envChecking } = useEnvironment();
  const { videos, addViaDialog, addViaFolder, addViaDrop, remove } = useVideoImport();

  const [qualityPreset, setQualityPreset] = useState('');
  const [frameRatePreset, setFrameRatePreset] = useState('');
  const [subtitleEnabled, setSubtitleEnabled] = useState(false);
  const [outputDir, setOutputDir] = useState('');

  useEffect(() => {
    let cancelled = false;
    getElectronAPI().getSettings().then((s) => {
      if (cancelled || !s) return;
      if (s.qualityPreset) setQualityPreset(s.qualityPreset);
      if (s.frameRatePreset) setFrameRatePreset(s.frameRatePreset);
      if (s.outputDir) setOutputDir(s.outputDir);
      if (s.subtitleEnabled) setSubtitleEnabled(s.subtitleEnabled);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const persistSettings = useRef(
    ((fn, ms) => {
      let timer;
      return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
    })(getElectronAPI().setSettings, 300)
  ).current;

  const updateQuality = (v) => { setQualityPreset(v); persistSettings({ qualityPreset: v }); };
  const updateFrameRate = (v) => { setFrameRatePreset(v); persistSettings({ frameRatePreset: v }); };
  const updateSubtitle = (v) => { setSubtitleEnabled(v); persistSettings({ subtitleEnabled: v }); };
  const updateOutputDir = (v) => { setOutputDir(v); persistSettings({ outputDir: v }); };

  const {
    tasks, isProcessing, isPaused, batchResult, warning, timeEstimate,
    start, cancelTask, cancelAll, pause, resume, dismissWarning,
  } = useTaskQueue({ videos, qualityPreset, frameRatePreset, subtitleEnabled, outputDir });

  const handleSelectOutputDir = async () => {
    const dir = await getElectronAPI().openOutputDir();
    if (dir) updateOutputDir(dir);
  };

  const validCount = videos.filter((v) => v.isValid).length;
  const canStart =
    validCount > 0 && qualityPreset && outputDir && !isProcessing;

  return (
    <div className="app">
      <Header />
      <EnvStatus env={envStatus} checking={envChecking} />

      {warning && (
        <div className="app-warning" role="alert" aria-live="assertive">
          <span className="app-warning-icon">&#9888;</span>
          <span className="app-warning-text">{warning}</span>
          <button className="app-warning-close" onClick={dismissWarning} aria-label="&#20851;&#38381;&#35686;&#21578;">&#10005;</button>
        </div>
      )}

      <main className="main-content">
        <TaskQueue
          tasks={tasks}
          isProcessing={isProcessing}
          isPaused={isPaused}
          batchResult={batchResult}
          onCancelTask={cancelTask}
          onCancelAll={cancelAll}
          onPause={pause}
          onResume={resume}
        />

        <div className="left-panel">
          <VideoUploader
            onImport={addViaDialog}
            onImportFolder={addViaFolder}
            onDrop={addViaDrop}
            disabled={isProcessing}
          />
          <VideoList
            videos={videos}
            onRemove={remove}
            disabled={isProcessing}
          />
        </div>

        <div className="right-panel">
          <SettingsPanel
            videos={videos}
            qualityPreset={qualityPreset}
            frameRatePreset={frameRatePreset}
            subtitleEnabled={subtitleEnabled}
            onQualityChange={updateQuality}
            onFrameRateChange={updateFrameRate}
            onSubtitleChange={updateSubtitle}
            disabled={isProcessing}
          />

          <OutputSettings
            outputDir={outputDir}
            onSelectDir={handleSelectOutputDir}
            disabled={isProcessing}
          />

          <TimeEstimate estimate={timeEstimate} />

          {canStart && (
            <div className="start-section">
              <button className="btn-start" onClick={start}>
                &#24320;&#22987;&#22788;&#29702; ({validCount} &#20010;&#35270;&#39057;{timeEstimate ? `, &#39044;&#35745; ${formatTimeEstimate(timeEstimate.totalSeconds)}` : ''})
              </button>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
