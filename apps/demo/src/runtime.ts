import {
  createStore,
  createSync,
  indexedDBAdapter,
  memoryServer,
  persist,
  type Collection,
  type PersistenceHandle,
  type Store,
  type SyncHandle,
  type SyncMutation,
  type SyncTransport,
} from 'trunkstate';

export const SERVER_LOG_KEY = 'trunkstate-demo-server-log';
const LOCK_NAME = 'trunkstate-demo-tab-lock';

export interface Note {
  id: string;
  title: string;
  body: string;
  pinned: boolean;
  createdAt: number;
}

export interface DeviceRuntime {
  readonly id: 'A' | 'B';
  readonly label: string;
  readonly store: Store;
  readonly notes: Collection<Note>;
  readonly persistence: PersistenceHandle;
  readonly sync: SyncHandle;
  readonly online: boolean;
  setOnline(value: boolean): void;
  readonly warnings: string[];
  subscribeWarnings(listener: () => void): () => void;
}

export interface DemoRuntime {
  readonly status: 'ready' | 'error' | 'locked';
  readonly error?: string;
  readonly devices?: readonly [DeviceRuntime, DeviceRuntime];
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

export interface DemoRuntimeOptions {
  storage?: Storage;
  debounceMs?: number;
  lockManager?: {
    request(
      name: string,
      options: { ifAvailable: boolean },
      callback: (lock: unknown) => Promise<void>,
    ): Promise<void>;
  };
}

function formatErr(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'code' in err) {
    const w = err as { code: string; collection?: string; id?: string; field?: string };
    return `Aviso sync (${w.code}): ${w.collection ?? ''}/${w.id ?? ''}${w.field ? '.' + w.field : ''}`;
  }
  return String(err);
}

function parseServerJournal(raw: string | null): SyncMutation[] {
  if (raw === null) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('El registro del servidor en localStorage está corrupto (no es un array).');
  }
  for (const m of parsed) {
    if (
      !m ||
      typeof m !== 'object' ||
      typeof (m as SyncMutation).mutationId !== 'string' ||
      typeof (m as SyncMutation).clientId !== 'string' ||
      !Array.isArray((m as SyncMutation).ops)
    ) {
      throw new Error('El registro del servidor en localStorage está corrupto.');
    }
  }
  return parsed as SyncMutation[];
}

export async function createDemoRuntime(opts: DemoRuntimeOptions = {}): Promise<DemoRuntime> {
  const storage = opts.storage ?? globalThis.localStorage;
  const debounceMs = opts.debounceMs ?? 250;
  const locks =
    opts.lockManager !== undefined ? opts.lockManager : globalThis.navigator?.locks;

  let releaseLock: (() => void) | null = null;
  let lockPromise: Promise<unknown> = Promise.resolve();
  if (locks) {
    let resolveAcquired!: (ok: boolean) => void;
    const acquiredPromise = new Promise<boolean>((r) => {
      resolveAcquired = r;
    });
    lockPromise = locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolveAcquired(false);
        return Promise.resolve();
      }
      resolveAcquired(true);
      return new Promise<void>((res) => {
        releaseLock = res;
      });
    });
    const acquired = await acquiredPromise;

    if (!acquired) {
      await lockPromise.catch(() => { });
      return {
        status: 'locked',
        error: 'Ya hay otra pestaña de la demo abierta. Cierra la otra pestaña para evitar conflictos.',
        async reset() { },
        async dispose() { },
      };
    }
  }

  let devices: [DeviceRuntime, DeviceRuntime] | undefined;

  const dispose = async () => {
    if (devices) {
      for (const d of devices) {
        d.sync.stop();
        d.persistence.stop();
      }
    }
    releaseLock?.();
    releaseLock = null;
    await lockPromise.catch(() => { });
  };

  const reset = async () => {
    if (devices) {
      for (const d of devices) d.sync.stop();
      for (const d of devices) await d.persistence.clear();
      for (const d of devices) d.persistence.stop();
    } else {
      await indexedDBAdapter({ dbName: 'trunkstate-demo-a', key: 'main' }).clear();
      await indexedDBAdapter({ dbName: 'trunkstate-demo-b', key: 'main' }).clear();
    }
    storage.removeItem(SERVER_LOG_KEY);
  };

  let journal: SyncMutation[];
  let serverVersion = 0;
  const server = memoryServer();
  const baseTransport = server.transport();

  try {
    journal = parseServerJournal(storage.getItem(SERVER_LOG_KEY));
    for (const m of journal) {
      const res = await baseTransport.push(m);
      serverVersion = res.serverVersion;
    }
  } catch (err) {
    return {
      status: 'error',
      error: `Error al restaurar el servidor: ${formatErr(err)}`,
      reset,
      dispose,
    };
  }

  const seenMutationIds = new Set(journal.map((m) => m.mutationId));

  async function initDevice(id: 'A' | 'B', label: string, dbName: string): Promise<DeviceRuntime> {
    const store = createStore();
    const notes = store.collection<Note>('notes', {
      merge: { title: 'last-write-wins', body: 'last-write-wins', pinned: 'or' },
    });

    const warnings: string[] = [];
    const warningListeners = new Set<() => void>();
    const pushWarning = (msg: string) => {
      warnings.push(msg);
      for (const l of [...warningListeners]) l();
    };

    const persistence = persist(store, {
      adapter: indexedDBAdapter({ dbName, key: 'main' }),
      debounceMs,
      onError: (err) => pushWarning(`Persistencia: ${formatErr(err)}`),
    });

    await persistence.ready;

    let online = true;
    const transport: SyncTransport = {
      async push(mutation) {
        if (!online) throw new Error('Dispositivo sin conexión');
        const res = await baseTransport.push(mutation);
        if (!seenMutationIds.has(mutation.mutationId)) {
          const nextJournal = [...journal, mutation];
          storage.setItem(SERVER_LOG_KEY, JSON.stringify(nextJournal));
          journal = nextJournal;
          seenMutationIds.add(mutation.mutationId);
        }
        return res;
      },
      async pull(sinceVersion) {
        if (!online) throw new Error('Dispositivo sin conexión');
        return baseTransport.pull(sinceVersion);
      },
    };

    const sync = createSync(store, {
      transport,
      clientId: `device-${id}`,
      onError: (err) => pushWarning(formatErr(err)),
    });

    return {
      id,
      label,
      store,
      notes,
      persistence,
      sync,
      get online() {
        return online;
      },
      setOnline(value: boolean) {
        online = value;
      },
      warnings,
      subscribeWarnings(listener) {
        warningListeners.add(listener);
        return () => warningListeners.delete(listener);
      },
    };
  }

  try {
    const devA = await initDevice('A', 'Dispositivo A', 'trunkstate-demo-a');
    const devB = await initDevice('B', 'Dispositivo B', 'trunkstate-demo-b');
    devices = [devA, devB];

    if (devA.sync.status().cursor > serverVersion || devB.sync.status().cursor > serverVersion) {
      return {
        status: 'error',
        error:
          'Los cursores locales no coinciden con el registro del servidor. Puedes reiniciar la demo para limpiar los datos.',
        reset,
        dispose,
      };
    }

    return {
      status: 'ready',
      devices,
      reset,
      dispose,
    };
  } catch (err) {
    return {
      status: 'error',
      error: `Error al inicializar dispositivos: ${formatErr(err)}`,
      reset,
      dispose,
    };
  }
}

