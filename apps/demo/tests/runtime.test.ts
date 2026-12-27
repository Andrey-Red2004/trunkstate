import 'fake-indexeddb/auto';
import { indexedDBAdapter } from 'trunkstate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVER_LOG_KEY, createDemoRuntime, type Note } from '../src/runtime';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

function byIdSorted(notes: Note[]): Note[] {
  return [...notes].sort((a, b) => a.id.localeCompare(b.id));
}

describe('demo runtime', () => {
  let storage: Storage;

  beforeEach(async () => {
    storage = createMemoryStorage();
    await indexedDBAdapter({ dbName: 'trunkstate-demo-a', key: 'main' }).clear();
    await indexedDBAdapter({ dbName: 'trunkstate-demo-b', key: 'main' }).clear();
  });

  afterEach(async () => {
    await indexedDBAdapter({ dbName: 'trunkstate-demo-a', key: 'main' }).clear();
    await indexedDBAdapter({ dbName: 'trunkstate-demo-b', key: 'main' }).clear();
  });

  it('persists synced and unsynced notes across reload and replays server log', async () => {
    const r1 = await createDemoRuntime({ storage, debounceMs: 5 });
    expect(r1.status).toBe('ready');
    const [a1, b1] = r1.devices!;

    a1.notes.insert({ id: 'n1', title: 'Synced', body: 'ok', pinned: false, createdAt: 1 });
    await a1.sync.now();
    await b1.sync.now();

    // Unsynced local note on B
    b1.notes.insert({ id: 'n2', title: 'Unsynced', body: 'local', pinned: true, createdAt: 2 });
    await a1.persistence.flush();
    await b1.persistence.flush();
    r1.dispose();

    // Reload
    const r2 = await createDemoRuntime({ storage, debounceMs: 5 });
    expect(r2.status).toBe('ready');
    const [a2, b2] = r2.devices!;
    expect(a2.notes.get('n1')?.title).toBe('Synced');
    expect(b2.notes.get('n2')?.title).toBe('Unsynced');
    expect(b2.sync.status().pending).toBe(1);

    await b2.sync.now();
    await a2.sync.now();
    expect(byIdSorted(a2.notes.all())).toEqual(byIdSorted(b2.notes.all()));
    expect(a2.notes.get('n2')?.title).toBe('Unsynced');

    await r2.reset();
    r2.dispose();
  });

  it('handles offline edits, concurrent edits on same note, and delete vs edit converging by id', async () => {
    const r = await createDemoRuntime({ storage, debounceMs: 5 });
    const [a, b] = r.devices!;

    a.notes.insert({ id: '1', title: 'Base', body: 'v0', pinned: false, createdAt: 1 });
    a.notes.insert({ id: '2', title: 'ToDelete', body: 'v0', pinned: false, createdAt: 2 });
    await a.sync.now();
    await b.sync.now();

    // Go offline on A, edit '1' on both
    a.setOnline(false);
    a.notes.update('1', { body: 'from-A', pinned: true });
    b.notes.update('1', { title: 'from-B', pinned: false });

    await a.sync.now(); // fails because A is offline
    expect(a.sync.status().pending).toBeGreaterThan(0);

    a.setOnline(true);
    await a.sync.now();
    await b.sync.now();
    await a.sync.now();

    expect(byIdSorted(a.notes.all())).toEqual(byIdSorted(b.notes.all()));
    expect(a.notes.get('1')?.pinned).toBe(true);

    // Delete '2' on A and sync first, then B edits '2' offline and syncs -> B reports warning
    b.setOnline(false);
    a.notes.remove('2');
    b.notes.update('2', { title: 'zombie' });
    await a.sync.now();

    b.setOnline(true);
    await b.sync.now();
    await a.sync.now();

    expect(byIdSorted(a.notes.all())).toEqual(byIdSorted(b.notes.all()));
    expect(a.notes.get('2')).toBeUndefined();
    expect(b.warnings.length).toBeGreaterThan(0);

    await r.reset();
    r.dispose();
  });

  it('fails push and keeps mutation in outbox if localStorage write fails', async () => {
    const failingStorage: Storage = {
      ...storage,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const r = await createDemoRuntime({ storage: failingStorage, debounceMs: 5 });
    const [a] = r.devices!;

    a.notes.insert({ id: '1', title: 'Fail', body: '', pinned: false, createdAt: 1 });
    await a.sync.now();

    expect(a.sync.status().pending).toBe(1);
    expect(a.sync.status().lastError).toBeTruthy();
    expect(a.warnings.some((w) => /QuotaExceededError/i.test(w))).toBe(true);

    await r.reset();
    r.dispose();
  });

  it('reset() clears both IndexedDBs and server log even with a pending debounced save', async () => {
    const r1 = await createDemoRuntime({ storage, debounceMs: 50 });
    const [a1] = r1.devices!;
    a1.notes.insert({ id: 'x', title: 'Temp', body: '', pinned: false, createdAt: 1 });
    await a1.sync.now();
    // Trigger another edit so debounce timer is pending when reset() is called
    a1.notes.update('x', { title: 'PendingSave' });

    await r1.reset();
    r1.dispose();

    expect(storage.getItem(SERVER_LOG_KEY)).toBeNull();

    // Reload: NO notes should reappear
    const r2 = await createDemoRuntime({ storage, debounceMs: 5 });
    expect(r2.status).toBe('ready');
    const [a2, b2] = r2.devices!;
    expect(a2.notes.all()).toEqual([]);
    expect(b2.notes.all()).toEqual([]);
    r2.dispose();
  });

  it('reports error without deleting data when server log is corrupt', async () => {
    storage.setItem(SERVER_LOG_KEY, '{not-valid-json');
    const r = await createDemoRuntime({ storage, debounceMs: 5 });
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/corrupt|servidor/i);
    // Data NOT deleted automatically
    expect(storage.getItem(SERVER_LOG_KEY)).toBe('{not-valid-json');

    await r.reset();
    expect(storage.getItem(SERVER_LOG_KEY)).toBeNull();
    r.dispose();
  });

  it('blocks a second tab when navigator.locks reports lock unavailable', async () => {
    const busyLocks = {
      request: vi.fn(async (_name: string, _opts: unknown, cb: (lock: unknown) => Promise<void>) => {
        await cb(null);
      }),
    };
    const r = await createDemoRuntime({ storage, lockManager: busyLocks as any });
    expect(r.status).toBe('locked');
    r.dispose();
  });
});
