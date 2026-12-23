import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  EMPTY_STATE,
  type BranchHandle,
  type BranchStatus,
  type MergeOptions,
  type MergeResult,
  type State,
} from 'trunkstate';
import { useStore } from './context';
import type { ReactiveCollection } from './useCollection';

const EMPTY_DOCS: Readonly<Record<string, never>> = Object.freeze({});
const noop = () => () => {};
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export interface UseBranchResult {
  readonly branch: BranchHandle | null;
  readonly status: BranchStatus | null;
  begin(name?: string): BranchHandle;
  merge(opts?: MergeOptions): MergeResult;
  discard(): void;
  collection<T extends { id: string }>(name: string): ReactiveCollection<T>;
}

export function useBranch(): UseBranchResult {
  const store = useStore();
  const [branch, setBranch] = useState<BranchHandle | null>(null);
  const branchRef = useRef<BranchHandle | null>(null);
  const collectionCacheRef = useRef(
    new Map<string, { branch: BranchHandle; docs: unknown; handle: ReactiveCollection<any> }>(),
  );

  const subscribe = useCallback(
    (listener: () => void) => (branch ? branch.subscribe(listener) : noop()),
    [branch],
  );

  const getStateSnapshot = useCallback(
    (): State => (branch ? branch.getState() : EMPTY_STATE),
    [branch],
  );

  const getStatusSnapshot = useCallback(
    (): BranchStatus | null => (branch ? branch.status() : null),
    [branch],
  );

  const branchState = useSyncExternalStore(subscribe, getStateSnapshot, getStateSnapshot);
  const status = useSyncExternalStore(subscribe, getStatusSnapshot, getStatusSnapshot);

  useEffect(() => {
    return () => {
      if (branchRef.current?.status() === 'open') {
        branchRef.current.discard();
        branchRef.current = null;
      }
    };
  }, []);

  const begin = useCallback(
    (name?: string): BranchHandle => {
      if (branchRef.current && branchRef.current.status() === 'open') {
        return branchRef.current;
      }
      const next = store.history.branch(name);
      branchRef.current = next;
      setBranch(next);
      return next;
    },
    [store],
  );

  const merge = useCallback((opts?: MergeOptions): MergeResult => {
    if (!branchRef.current) {
      throw new Error('trunkstate-react: no active branch to merge');
    }
    return branchRef.current.merge(opts);
  }, []);

  const discard = useCallback((): void => {
    if (!branchRef.current) {
      throw new Error('trunkstate-react: no active branch to discard');
    }
    branchRef.current.discard();
  }, []);

  const collection = useCallback(
    <T extends { id: string }>(name: string): ReactiveCollection<T> => {
      const active = branchRef.current;
      if (!active) {
        throw new Error('trunkstate-react: call begin() before accessing branch.collection()');
      }
      const state = active === branch ? branchState : active.getState();
      const byId = (state[name] ?? EMPTY_DOCS) as Readonly<Record<string, T>>;
      const cached = collectionCacheRef.current.get(name);
      if (cached && cached.branch === active && cached.docs === byId) {
        return cached.handle as ReactiveCollection<T>;
      }
      const col = active.collection<T>(name);
      const handle: ReactiveCollection<T> = {
        items: Object.values(byId),
        byId,
        get: (id) => (has(byId, id) ? byId[id] : undefined),
        insert: col.insert,
        update: col.update,
        remove: col.remove,
      };
      collectionCacheRef.current.set(name, { branch: active, docs: byId, handle });
      return handle;
    },
    [branch, branchState],
  );

  return {
    branch,
    status,
    begin,
    merge,
    discard,
    collection,
  };
}
