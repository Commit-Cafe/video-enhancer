import { useEffect, useState } from 'react';
import { getElectronAPI } from '../lib/electron.js';

/**
 * Runs the env self-check once on mount and returns the result.
 *
 * State:
 *  - envStatus: object | null  — what `electronAPI.checkEnvironment` returns
 *  - envChecking: boolean      — true while the first check is in flight
 *  - recheck: () => void       — manual retry (exposed for future "刷新" button)
 */
export function useEnvironment() {
  const [envStatus, setEnvStatus] = useState(null);
  const [envChecking, setEnvChecking] = useState(true);

  const check = async () => {
    setEnvChecking(true);
    try {
      const env = await getElectronAPI().checkEnvironment();
      setEnvStatus(env);
    } catch (_) { /* leave envStatus as-is; UI shows "check failed" */ }
    setEnvChecking(false);
  };

  useEffect(() => {
    check();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount
  }, []);

  return { envStatus, envChecking, recheck: check };
}
