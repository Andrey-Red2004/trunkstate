import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useStore } from './context';

const EMPTY_DOCS: Readonly<Record<string, never>> = Object.freeze({});
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export interface ReactiveCollection<T extends { id: string }> {
  readonly items: T[];
  readonly byId: Readonly<Record<string, T>>;
  get(id: string): T | undefined;
  insert(doc: Omit<T, 'id'> & { id?: string }): string;
  update(id: string, patch: Partial<Omit<T, 'id'>>): void;
  remove(id: string): void;
}

export function useCollection<T extends { id: string }>(name: string): ReactiveCollection<T> {
  const store = useStore();

  const getSnapshot = useCallback(
    () => (store.getState()[name] ?? EMPTY_DOCS) as Readonly<Record<string, T>>,
    [store, name],
  );

  const byId = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);

  return useMemo(() => {
    const col = store.collection<T>(name);
    const items = Object.values(byId);
    return {
      items,
      byId,
      get: (id) => (has(byId, id) ? byId[id] : undefined),
      insert: col.insert,
      update: col.update,
      remove: col.remove,
    };
  }, [store, name, byId]);
}
