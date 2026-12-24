import type { Store } from './store';

export interface StorageRecord {
  data: string;
  rev: string;
}

export interface StorageAdapter {
  load(): Promise<StorageRecord | null>;
  save(record: StorageRecord, expectedRev: string | null): Promise<void>;
  clear(): Promise<void>;
}

export class RevisionConflictError extends Error {
  constructor(message = 'trunkstate: storage was modified by another tab or instance') {
    super(message);
    this.name = 'RevisionConflictError';
  }
}

export interface PersistOptions {
  adapter: StorageAdapter;
  debounceMs?: number;
  onError?: (error: unknown) => void;
}

export interface PersistenceHandle {
  readonly ready: Promise<void>;
  flush(): Promise<void>;
  stop(): void;
  clear(): Promise<void>;
}

export interface IndexedDBAdapterOptions {
  dbName: string;
  storeName?: string;
  key?: string;
}

const genToken = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function memoryAdapter(): StorageAdapter {
  let stored: StorageRecord | null = null;
  return {
    async load() {
      return stored ? { ...stored } : null;
    },
    async save(record, expectedRev) {
      const currentRev = stored?.rev ?? null;
      if (currentRev !== expectedRev) {
        throw new RevisionConflictError();
      }
      stored = { ...record };
    },
    async clear() {
      stored = null;
    },
  };
}

export function indexedDBAdapter(opts: IndexedDBAdapterOptions): StorageAdapter {
  const { dbName, storeName = 'trunkstate', key = 'main' } = opts;

  const openDb = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const req = globalThis.indexedDB.open(dbName);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (db.objectStoreNames.contains(storeName)) {
          resolve(db);
          return;
        }
        const nextVersion = db.version + 1;
        db.close();
        const upgradeReq = globalThis.indexedDB.open(dbName, nextVersion);
        upgradeReq.onupgradeneeded = () => {
          const udb = upgradeReq.result;
          if (!udb.objectStoreNames.contains(storeName)) {
            udb.createObjectStore(storeName);
          }
        };
        upgradeReq.onsuccess = () => resolve(upgradeReq.result);
        upgradeReq.onerror = () =>
          reject(upgradeReq.error ?? new Error('trunkstate: failed to upgrade IndexedDB'));
        upgradeReq.onblocked = () =>
          reject(new Error('trunkstate: IndexedDB upgrade blocked by another connection'));
      };
      req.onerror = () => reject(req.error ?? new Error('trunkstate: failed to open IndexedDB'));
    });

  return {
    async load() {
      const db = await openDb();
      return new Promise<StorageRecord | null>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.get(key);
        let result: StorageRecord | null = null;

        req.onsuccess = () => {
          result = (req.result as StorageRecord | undefined) ?? null;
        };
        tx.oncomplete = () => {
          db.close();
          resolve(result);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error('trunkstate: IndexedDB load aborted'));
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('trunkstate: IndexedDB load failed'));
        };
      });
    },

    async save(record, expectedRev) {
      const db = await openDb();
      return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.get(key);
        let conflict = false;

        req.onsuccess = () => {
          const currentRev = (req.result as StorageRecord | undefined)?.rev ?? null;
          if (currentRev !== expectedRev) {
            conflict = true;
            tx.abort();
            return;
          }
          store.put(record, key);
        };
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          reject(
            conflict
              ? new RevisionConflictError()
              : (tx.error ?? new Error('trunkstate: IndexedDB save aborted')),
          );
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('trunkstate: IndexedDB save failed'));
        };
      });
    },

    async clear() {
      const db = await openDb();
      return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        store.delete(key);

        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error('trunkstate: IndexedDB clear aborted'));
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error('trunkstate: IndexedDB clear failed'));
        };
      });
    },
  };
}

/**
 * Automatically persists and restores a store's event log using a StorageAdapter.
 * Note: saves the full `history.export()` payload, so serialization cost grows with log size.
 */
export function persist(store: Store, options: PersistOptions): PersistenceHandle {
  const { adapter, debounceMs = 250, onError } = options;

  const hasInitialContent = store.history.log().length > 0 || store.history.branches().length > 0;
  let loaded = false;
  let clearedBeforeLoad = false;
  let stopped = false;
  let isImporting = false;
  let dirty = false;
  let expectedRev: string | null = null;
  let terminalError: unknown = null;
  let lastSaveError: unknown = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queue: Promise<void> = Promise.resolve();
  let saveQueued = false;
  let rejectReadyEarly: ((err: unknown) => void) | null = null;

  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      void flush().catch(() => {});
    }
  };

  const onPageHide = () => {
    void flush().catch(() => {});
  };

  const unsubscribe = store.history.subscribe(() => {
    if (isImporting || stopped) return;
    if (!loaded) {
      const err = new Error('trunkstate: store was modified before persistence finished loading');
      stopped = true;
      terminalError = err;
      cleanupListeners();
      rejectReadyEarly?.(err);
      return;
    }
    dirty = true;
    scheduleSave();
  });

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pagehide', onPageHide);
  }

  function cleanupListeners() {
    clearTimer();
    unsubscribe();
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('pagehide', onPageHide);
    }
  }

  function scheduleSave() {
    if (stopped || !loaded) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void runSave();
    }, debounceMs);
  }

  function runSave(): Promise<void> {
    if (!loaded || stopped || !dirty) return queue;
    if (saveQueued) return queue;

    saveQueued = true;
    return enqueue(async () => {
      saveQueued = false;
      while (dirty && !stopped) {
        dirty = false;
        lastSaveError = null;
        const rev = genToken();
        const data = store.history.export();
        try {
          await adapter.save({ data, rev }, expectedRev);
          expectedRev = rev;
        } catch (err) {
          lastSaveError = err;
          onError?.(err);
          if (err instanceof RevisionConflictError) {
            stopped = true;
            terminalError = err;
            cleanupListeners();
            break;
          }
          dirty = true;
          break;
        }
      }
    });
  }

  const ready = new Promise<void>((resolve, reject) => {
    rejectReadyEarly = reject;

    (async () => {
      let record: StorageRecord | null;
      try {
        record = await adapter.load();
      } catch (err) {
        if (stopped) return;
        onError?.(err);
        stopped = true;
        terminalError = err;
        cleanupListeners();
        reject(err);
        return;
      }

      if (stopped) return;

      if (clearedBeforeLoad) {
        loaded = true;
        resolve();
        return;
      }

      if (record !== null) {
        if (hasInitialContent) {
          const err = new Error('trunkstate: store already has data while storage is non-empty');
          stopped = true;
          terminalError = err;
          cleanupListeners();
          reject(err);
          return;
        }

        isImporting = true;
        try {
          store.history.import(record.data);
        } catch (err) {
          onError?.(err);
          stopped = true;
          terminalError = err;
          cleanupListeners();
          reject(err);
          return;
        } finally {
          isImporting = false;
        }

        expectedRev = record.rev;
        loaded = true;
        resolve();
        return;
      }

      loaded = true;
      if (hasInitialContent) {
        dirty = true;
        void runSave();
      }
      resolve();
    })();
  });

  async function flush(): Promise<void> {
    await ready;
    if (stopped) {
      throw terminalError ?? new Error('trunkstate: persistence is stopped');
    }
    clearTimer();
    await queue;
    if (dirty && !stopped) {
      await runSave();
    }
    if (stopped) {
      throw terminalError ?? new Error('trunkstate: persistence is stopped');
    }
    if (lastSaveError !== null) {
      throw lastSaveError;
    }
  }

  function stop(): void {
    stopped = true;
    cleanupListeners();
  }

  async function clear(): Promise<void> {
    clearTimer();
    dirty = false;
    clearedBeforeLoad = true;
    await enqueue(async () => {
      await ready.catch(() => {});
      await adapter.clear();
      if (!stopped) {
        expectedRev = null;
      }
    });
  }

  return { ready, flush, stop, clear };
}
