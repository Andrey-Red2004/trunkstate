import { useCallback, useSyncExternalStore } from 'react';
import type { PendingAction } from 'trunkstate';
import { useStore } from './context';

export function usePending(): readonly PendingAction[] {
  const store = useStore();
  const getSnapshot = useCallback(() => store.pending(), [store]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
