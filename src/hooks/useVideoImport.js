import { useCallback, useState } from 'react';
import { getElectronAPI } from '../lib/electron.js';

/**
 * Manages the imported-video list and the three ways videos get added
 * (native file picker, folder picker, and drag-and-drop).
 * All paths funnel through the same dedupe + analyze pipeline.
 */
export function useVideoImport() {
  const [videos, setVideos] = useState([]);

  const mergeAnalyzed = useCallback(async (filePaths) => {
    if (!filePaths || filePaths.length === 0) return;
    const results = await getElectronAPI().analyzeVideos(filePaths);
    setVideos((prev) => {
      const existing = new Set(prev.map((v) => v.filePath));
      const fresh = results.filter((v) => !existing.has(v.filePath));
      return [...prev, ...fresh];
    });
  }, []);

  const addViaDialog = useCallback(async () => {
    try {
      const filePaths = await getElectronAPI().openVideoFiles();
      await mergeAnalyzed(filePaths);
    } catch (err) {
      console.error('Import failed:', err);
    }
  }, [mergeAnalyzed]);

  const addViaFolder = useCallback(async () => {
    try {
      const filePaths = await getElectronAPI().openVideoFolder();
      await mergeAnalyzed(filePaths);
    } catch (err) {
      console.error('Folder import failed:', err);
    }
  }, [mergeAnalyzed]);

  const addViaDrop = useCallback(
    async (filePaths) => {
      try {
        await mergeAnalyzed(filePaths);
      } catch (err) {
        console.error('Drop import failed:', err);
      }
    },
    [mergeAnalyzed],
  );

  const remove = useCallback((filePath) => {
    setVideos((prev) => prev.filter((v) => v.filePath !== filePath));
  }, []);

  return { videos, addViaDialog, addViaFolder, addViaDrop, remove };
}
