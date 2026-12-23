import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import type { BranchInfo, Seq, State, TipInfo } from 'trunkstate';
import { useStore } from './context';

export interface UseHistoryResult {
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly head: Seq;
  readonly tips: TipInfo[];
  readonly branches: BranchInfo[];
  readonly checkout: (seq: Seq) => void;
  readonly stateAt: (seq: Seq) => State;
}

export function useHistory(): UseHistoryResult {
  const store = useStore();
  const cacheRef = useRef<{ version: number; snapshot: UseHistoryResult } | null>(null);

  const actions = useMemo(
    () => ({
      undo: () => store.history.undo(),
      redo: () => store.history.redo(),
      checkout: (seq: Seq) => store.history.checkout(seq),
      stateAt: (seq: Seq) => store.history.stateAt(seq),
    }),
    [store],
  );

  const getSnapshot = useCallback((): UseHistoryResult => {
    const version = store.history.version();
    if (cacheRef.current && cacheRef.current.version === version) {
      return cacheRef.current.snapshot;
    }
    const snapshot: UseHistoryResult = {
      ...actions,
      canUndo: store.history.canUndo(),
      canRedo: store.history.canRedo(),
      head: store.history.head(),
      tips: store.history.tips(),
      branches: store.history.branches(),
    };
    cacheRef.current = { version, snapshot };
    return snapshot;
  }, [store, actions]);

  return useSyncExternalStore(store.history.subscribe, getSnapshot, getSnapshot);
}
