import { useCallback, useEffect, useRef, useState } from 'react';
import { getElectronAPI } from '../lib/electron.js';

/**
 * Owns the task queue lifecycle:
 *  - subscribes to progress / complete / error / batchComplete / warning events
 *  - builds the batch payload from the current video list + settings
 *  - exposes start / cancelTask / cancelAll / pause / resume actions
 *
 * Time estimation is folded in here because it shares the same dependency
 * shape (videos + the two preset ids) and there's no benefit to keeping
 * it in a separate hook.
 */
export function useTaskQueue({ videos, qualityPreset, frameRatePreset, subtitleEnabled, outputDir }) {
  const [tasks, setTasks] = useState([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [batchResult, setBatchResult] = useState(null);
  const [warning, setWarning] = useState(null);
  const [timeEstimate, setTimeEstimate] = useState(null);

  // --- Subscriptions (mount once, unsubscribe on unmount) ---
  useEffect(() => {
    const api = getElectronAPI();
    const subs = [
      api.onTaskProgress((data) => {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === data.taskId
              ? { ...t, status: data.status, phase: data.phase,
                  progress: data.progress, elapsed: data.elapsed }
              : t,
          ),
        );
      }),
      api.onTaskComplete((data) => {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === data.taskId
              ? { ...t, status: 'complete', progress: 1, outputPath: data.outputPath }
              : t,
          ),
        );
      }),
      api.onTaskError((data) => {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === data.taskId ? { ...t, status: 'error', error: data.error } : t,
          ),
        );
      }),
      api.onBatchComplete((data) => {
        setIsProcessing(false);
        setIsPaused(false);
        setBatchResult(data);
      }),
      api.onTaskWarning((data) => {
        if (data && (data.kind === 'disk-space' || data.kind === 'vram')) setWarning(data.message);
      }),
    ];
    return () => subs.forEach((fn) => fn && fn());
  }, []);

  const estimateTimerRef = useRef(null);

  // --- Auto-estimate when inputs change (debounced 300ms) ---
  useEffect(() => {
    if (videos.length === 0 || !qualityPreset || !frameRatePreset) {
      setTimeEstimate(null);
      return;
    }
    const estimateTasks = videos
      .filter((v) => v.isValid)
      .map((v) => ({
        id: v.filePath,
        width: v.width, height: v.height, fps: v.fps, duration: v.duration,
        qualityPreset, frameRatePreset, subtitleEnabled: !!subtitleEnabled,
      }));
    if (estimateTasks.length === 0) {
      setTimeEstimate(null);
      return;
    }
    if (estimateTimerRef.current) clearTimeout(estimateTimerRef.current);
    estimateTimerRef.current = setTimeout(() => {
      getElectronAPI()
        .estimateTime(estimateTasks)
        .then((r) => { setTimeEstimate(r); })
        .catch(() => { setTimeEstimate(null); });
    }, 300);
    return () => {
      if (estimateTimerRef.current) clearTimeout(estimateTimerRef.current);
    };
  }, [videos, qualityPreset, frameRatePreset, subtitleEnabled]);

  // --- Actions ---
  const start = useCallback(async () => {
    if (videos.length === 0 || !qualityPreset || !frameRatePreset || !outputDir) return;
    const batchTasks = videos
      .filter((v) => v.isValid)
      .map((v) => ({
        id: v.filePath,
        filePath: v.filePath,
        fileName: v.fileName,
        width: v.width, height: v.height, fps: v.fps, duration: v.duration,
        qualityPreset, frameRatePreset, subtitleEnabled: !!subtitleEnabled, outputDir,
      }));
    if (batchTasks.length === 0) return;

    setTasks(batchTasks.map((t) => ({
      id: t.id, fileName: t.fileName,
      status: 'queued', phase: '', progress: 0, elapsed: 0,
      outputPath: null, error: null,
    })));
    setIsProcessing(true);
    setIsPaused(false);
    setBatchResult(null);
    setWarning(null);
    await getElectronAPI().startBatch(batchTasks);
  }, [videos, qualityPreset, frameRatePreset, subtitleEnabled, outputDir]);

  const cancelTask = useCallback(async (taskId) => {
    await getElectronAPI().cancelTask(taskId);
    setTasks((prev) =>
      prev.map((t) => (t.id === taskId ? { ...t, status: 'cancelled' } : t)),
    );
  }, []);

  const cancelAll = useCallback(async () => {
    await getElectronAPI().cancelAll();
    setTasks((prev) =>
      prev.map((t) =>
        t.status === 'queued' || t.status === 'processing' || t.status === 'paused'
          ? { ...t, status: 'cancelled' }
          : t,
      ),
    );
    setIsProcessing(false);
    setIsPaused(false);
  }, []);

  const pause = useCallback(async () => {
    const result = await getElectronAPI().pauseBatch();
    if (result) {
      setIsPaused(true);
      setTasks((prev) =>
        prev.map((t) =>
          t.status === 'processing' ? { ...t, status: 'paused' } : t,
        ),
      );
    }
  }, []);

  const resume = useCallback(async () => {
    const result = await getElectronAPI().resumeBatch();
    if (result) {
      setIsPaused(false);
      setTasks((prev) =>
        prev.map((t) =>
          t.status === 'paused' ? { ...t, status: 'queued' } : t,
        ),
      );
    }
  }, []);

  const dismissWarning = useCallback(() => setWarning(null), []);

  return {
    tasks, isProcessing, isPaused, batchResult, warning, timeEstimate,
    start, cancelTask, cancelAll, pause, resume, dismissWarning,
  };
}
