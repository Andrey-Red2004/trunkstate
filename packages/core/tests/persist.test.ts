import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import {
  RevisionConflictError,
  createStore,
  indexedDBAdapter,
  memoryAdapter,
  persist,
  type StorageAdapter,
  type StorageRecord,
} from '../src';

type Todo = { id: string; title: string; done: boolean };

function makeStore() {
  let id = 0;
  let ts = 0;
  return createStore({ genId: () => `id${++id}`, now: () => ++ts });
}

function dbName(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2)}`;
}

describe('persistence: restore, redo, branches, and merge rules', () => {
  it('restores state, head, branches, and redo target across reload with indexedDBAdapter', async () => {
    const adapter = indexedDBAdapter({ dbName: dbName('restore'), key: 'main' });

    const s1 = makeStore();
    const t1 = s1.collection<Todo>('todos', { merge: { done: 'or' } });
    t1.insert({ id: 'a', title: 'first', done: false }); // seq 1
    t1.insert({ id: 'b', title: 'second', done: false }); // seq 2
    s1.history.undo(); // head=1, preferred[1]=2
    t1.insert({ id: 'c', title: 'third', done: false }); // seq 3
    s1.history.checkout(2);
    s1.history.undo(); // head=1, preferred[1]=2

    const branch = s1.history.branch('feat');
    branch.collection<Todo>('todos').update('a', { done: true });

    const p1 = persist(s1, { adapter, debounceMs: 10 });
    await p1.ready;
    await p1.flush();
    p1.stop();

    // Reload into a brand new store
    const s2 = makeStore();
    const t2 = s2.collection<Todo>('todos', { merge: { done: 'or' } });
    const p2 = persist(s2, { adapter, debounceMs: 10 });
    await p2.ready;

    expect(s2.history.head()).toBe(1);
    expect(t2.get('a')?.title).toBe('first');

    // Redo goes to seq 2 (preferred)
    expect(s2.history.redo()).toBe(true);
    expect(s2.history.head()).toBe(2);
    expect(t2.get('b')?.title).toBe('second');

    // Open branch restored and merge rules still work
    const restoredBranch = s2.history.getBranch(branch.id)!;
    expect(restoredBranch.status()).toBe('open');
    t2.update('a', { done: false });
    const mergeRes = restoredBranch.merge();
    expect(t2.get('a')?.done).toBe(true);
    expect(mergeRes.conflicts[0]?.resolution).toBe('or');

    p2.stop();
  });

  it('does not re-save right after loading if nothing changed', async () => {
    const base = memoryAdapter();
    const s1 = makeStore();
    s1.collection<Todo>('todos').insert({ id: 'a', title: 'a', done: false });
    const p1 = persist(s1, { adapter: base, debounceMs: 5 });
    await p1.ready;
    await p1.flush();
    p1.stop();

    const saveSpy = vi.fn(base.save);
    const spyAdapter: StorageAdapter = { ...base, save: saveSpy };

    const s2 = makeStore();
    const p2 = persist(s2, { adapter: spyAdapter, debounceMs: 5 });
    await p2.ready;
    await new Promise((r) => setTimeout(r, 25));
    expect(saveSpy).not.toHaveBeenCalled();
    p2.stop();
  });
});

describe('persistence: safety before ready and corrupt data', () => {
  it('rejects ready if store is modified (including branches) before load finishes, without overwriting', async () => {
    const backing = memoryAdapter();
    await backing.save({ data: makeStore().history.export(), rev: 'r1' }, null);

    let resolveLoad!: (v: StorageRecord | null) => void;
    const slowAdapter: StorageAdapter = {
      load: () => new Promise((r) => { resolveLoad = r; }),
      save: vi.fn(backing.save),
      clear: backing.clear,
    };

    const s = makeStore();
    const p = persist(s, { adapter: slowAdapter });
    s.history.branch('early-branch');

    resolveLoad(await backing.load());
    await expect(p.ready).rejects.toThrow(/modified before persistence finished loading/i);
    expect(slowAdapter.save).not.toHaveBeenCalled();
  });

  it('rejects ready when store already has events/branches AND storage is non-empty', async () => {
    const adapter = memoryAdapter();
    const s0 = makeStore();
    s0.collection<Todo>('todos').insert({ id: 'saved', title: 'saved', done: false });
    const p0 = persist(s0, { adapter });
    await p0.ready;
    await p0.flush();
    p0.stop();

    const s1 = makeStore();
    s1.collection<Todo>('todos').insert({ id: 'local', title: 'local', done: false });
    const p1 = persist(s1, { adapter });
    await expect(p1.ready).rejects.toThrow(/already has data/i);
    expect(s1.collection<Todo>('todos').get('saved')).toBeUndefined();
  });

  it('saves existing store data when storage is empty', async () => {
    const adapter = memoryAdapter();
    const s = makeStore();
    s.collection<Todo>('todos').insert({ id: 'pre', title: 'pre', done: false });

    const p = persist(s, { adapter, debounceMs: 10 });
    await p.ready;
    await p.flush();
    p.stop();

    const s2 = makeStore();
    const p2 = persist(s2, { adapter });
    await p2.ready;
    expect(s2.collection<Todo>('todos').get('pre')?.title).toBe('pre');
    p2.stop();
  });

  it('handles corrupt JSON without overwriting, and clear() works without reactivating saves', async () => {
    const adapter = memoryAdapter();
    await adapter.save({ data: '{corrupt-json', rev: 'bad' }, null);

    const onError = vi.fn();
    const saveSpy = vi.spyOn(adapter, 'save');
    const s = makeStore();
    const p = persist(s, { adapter, onError, debounceMs: 5 });

    await expect(p.ready).rejects.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((await adapter.load())?.data).toBe('{corrupt-json');

    // clear() works even after ready rejected, and does not reactivate saving
    await p.clear();
    expect(await adapter.load()).toBeNull();

    s.collection<Todo>('todos').insert({ id: 'x', title: 'x', done: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(saveSpy).not.toHaveBeenCalled();
  });
});

describe('persistence: debounce, serialization, retries, flush, clear, stop', () => {
  it('groups rapid changes via debounce and serializes slow saves with latest state', async () => {
    let savedRecord: StorageRecord | null = null;
    let inFlight = 0;
    let maxConcurrent = 0;
    let saveCalls = 0;
    let releaseFirstSave!: () => void;

    const slowAdapter: StorageAdapter = {
      load: async () => null,
      save: async (record) => {
        saveCalls++;
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        if (saveCalls === 1) {
          await new Promise<void>((r) => { releaseFirstSave = r; });
        }
        savedRecord = record;
        inFlight--;
      },
      clear: async () => { savedRecord = null; },
    };

    const s = makeStore();
    const todos = s.collection<Todo>('todos');
    const p = persist(s, { adapter: slowAdapter, debounceMs: 15 });
    await p.ready;

    // Rapid changes grouped into 1st save
    todos.insert({ id: 'a', title: '1', done: false });
    todos.update('a', { title: '2' });
    await new Promise((r) => setTimeout(r, 30));
    expect(saveCalls).toBe(1);

    // Edit while 1st save is in flight
    todos.update('a', { title: '3' });
    await new Promise((r) => setTimeout(r, 30));
    expect(saveCalls).toBe(1); // must NOT start a 2nd concurrent save

    releaseFirstSave();
    await p.flush();

    expect(maxConcurrent).toBe(1);
    expect(saveCalls).toBe(2);
    expect(JSON.parse(savedRecord!.data).events).toHaveLength(3);
    p.stop();
  });

  it('notifies onError on transient save failure and retries on next change', async () => {
    const inner = memoryAdapter();
    let shouldFail = true;
    const flakyAdapter: StorageAdapter = {
      load: inner.load,
      save: async (rec, rev) => {
        if (shouldFail) throw new Error('QuotaExceededError');
        return inner.save(rec, rev);
      },
      clear: inner.clear,
    };

    const onError = vi.fn();
    const s = makeStore();
    const todos = s.collection<Todo>('todos');
    const p = persist(s, { adapter: flakyAdapter, onError, debounceMs: 5 });
    await p.ready;

    todos.insert({ id: 'a', title: 'a', done: false });
    await expect(p.flush()).rejects.toThrow(/QuotaExceededError/);
    expect(onError).toHaveBeenCalledTimes(1);

    shouldFail = false;
    todos.update('a', { done: true });
    await expect(p.flush()).resolves.toBeUndefined();

    const s2 = makeStore();
    const p2 = persist(s2, { adapter: inner });
    await p2.ready;
    expect(s2.collection<Todo>('todos').get('a')?.done).toBe(true);
    p.stop();
    p2.stop();
  });

  it('clear() waits for in-flight save, cancels debounce, and does not save until next change', async () => {
    const inner = memoryAdapter();
    let releaseSave!: () => void;
    let first = true;
    const adapter: StorageAdapter = {
      load: inner.load,
      save: async (rec, rev) => {
        if (first) {
          first = false;
          await new Promise<void>((r) => { releaseSave = r; });
        }
        return inner.save(rec, rev);
      },
      clear: inner.clear,
    };

    const s = makeStore();
    const todos = s.collection<Todo>('todos');
    const p = persist(s, { adapter, debounceMs: 10 });
    await p.ready;

    todos.insert({ id: 'a', title: 'a', done: false });
    await new Promise((r) => setTimeout(r, 25)); // first save in flight

    const clearing = p.clear();
    releaseSave();
    await clearing;

    expect(await adapter.load()).toBeNull();

    // Next change saves normally
    todos.insert({ id: 'b', title: 'b', done: false });
    await p.flush();
    expect(await adapter.load()).not.toBeNull();
    p.stop();
  });

  it('flush() rejects when persistence has been stopped', async () => {
    const s = makeStore();
    const p = persist(s, { adapter: memoryAdapter() });
    await p.ready;
    p.stop();
    await expect(p.flush()).rejects.toThrow(/stopped/i);
  });
});

describe('persistence: multi-tab revision conflicts', () => {
  it('stops and notifies onError when another instance saves before this one (IndexedDB)', async () => {
    const name = dbName('conflict');
    const adapterA = indexedDBAdapter({ dbName: name, key: 'main' });
    const adapterB = indexedDBAdapter({ dbName: name, key: 'main' });

    const errA = vi.fn();
    const sA = makeStore();
    const sB = makeStore();
    const pA = persist(sA, { adapter: adapterA, onError: errA, debounceMs: 10 });
    await pA.ready;

    sA.collection<Todo>('todos').insert({ id: 'a', title: 'from-A', done: false });
    await pA.flush();

    const pB = persist(sB, { adapter: adapterB, debounceMs: 10 });
    await pB.ready;
    sB.collection<Todo>('todos').update('a', { title: 'from-B' });
    await pB.flush();

    // Now A tries to save with stale revision
    sA.collection<Todo>('todos').update('a', { title: 'stale-A' });
    await expect(pA.flush()).rejects.toBeInstanceOf(RevisionConflictError);
    expect(errA).toHaveBeenCalledTimes(1);

    // B's data was NOT overwritten
    const sCheck = makeStore();
    const pCheck = persist(sCheck, { adapter: adapterB });
    await pCheck.ready;
    expect(sCheck.collection<Todo>('todos').get('a')?.title).toBe('from-B');
    pB.stop();
    pCheck.stop();
  });

  it('detects conflict when instance A saves, instance B calls clear() and saves, and A tries to save', async () => {
    const name = dbName('clear-conflict');
    const adapterA = indexedDBAdapter({ dbName: name, key: 'main' });
    const adapterB = indexedDBAdapter({ dbName: name, key: 'main' });

    const errA = vi.fn();
    const sA = makeStore();
    const pA = persist(sA, { adapter: adapterA, onError: errA, debounceMs: 10 });
    await pA.ready;

    sA.collection<Todo>('todos').insert({ id: '1', title: 'A1', done: false });
    await pA.flush();

    const sB = makeStore();
    const pB = persist(sB, { adapter: adapterB, debounceMs: 10 });
    await pB.ready;
    await pB.clear();
    sB.collection<Todo>('todos').insert({ id: '2', title: 'B2', done: false });
    await pB.flush();

    // Instance A tries to save with its old revision token
    sA.collection<Todo>('todos').insert({ id: '3', title: 'A3', done: false });
    await expect(pA.flush()).rejects.toBeInstanceOf(RevisionConflictError);
    expect(errA).toHaveBeenCalledTimes(1);

    pB.stop();
  });
});

describe('persistence: clear queue, pre-ready clear, and multi-storeName', () => {
  it('queues clear() and saves so edits during clear() save afterwards without revision conflict', async () => {
    const inner = memoryAdapter();
    let releaseClear!: () => void;
    const adapter: StorageAdapter = {
      load: inner.load,
      save: inner.save,
      clear: async () => {
        await new Promise<void>((r) => { releaseClear = r; });
        return inner.clear();
      },
    };

    const onError = vi.fn();
    const s = makeStore();
    const todos = s.collection<Todo>('todos');
    const p = persist(s, { adapter, onError, debounceMs: 5 });
    await p.ready;

    todos.insert({ id: '1', title: 'first', done: false });
    await p.flush();

    const clearing = p.clear();
    // Edit while clear() is in flight
    todos.insert({ id: '2', title: 'after-clear', done: false });
    await new Promise((r) => setTimeout(r, 20));

    releaseClear();
    await clearing;
    await p.flush();

    expect(onError).not.toHaveBeenCalled();
    const loaded = await inner.load();
    expect(loaded).not.toBeNull();
    expect(JSON.parse(loaded!.data).events).toHaveLength(2);
    p.stop();
  });

  it('clear() called before ready prevents importing stale data and still works if load fails', async () => {
    const inner = memoryAdapter();
    const sOld = makeStore();
    sOld.collection<Todo>('todos').insert({ id: 'stale', title: 'stale', done: false });
    await inner.save({ data: sOld.history.export(), rev: 'r1' }, null);

    let releaseLoad!: (v: StorageRecord | null) => void;
    const slowAdapter: StorageAdapter = {
      load: () => new Promise((r) => { releaseLoad = r; }),
      save: inner.save,
      clear: inner.clear,
    };

    const s = makeStore();
    const p = persist(s, { adapter: slowAdapter, debounceMs: 5 });
    const clearing = p.clear();

    releaseLoad(await inner.load());
    await p.ready;
    await clearing;

    expect(s.collection<Todo>('todos').get('stale')).toBeUndefined();
    expect(await inner.load()).toBeNull();
    p.stop();

    // Also works if load fails
    const failingAdapter: StorageAdapter = {
      load: () => Promise.reject(new Error('load failed')),
      save: inner.save,
      clear: vi.fn(inner.clear),
    };
    const s2 = makeStore();
    const p2 = persist(s2, { adapter: failingAdapter });
    await expect(p2.clear()).resolves.toBeUndefined();
    expect(failingAdapter.clear).toHaveBeenCalledTimes(1);
    await expect(p2.ready).rejects.toThrow(/load failed/);
  });

  it('supports two different storeNames in the same IndexedDB dbName', async () => {
    const name = dbName('shared-db');
    const adapterA = indexedDBAdapter({ dbName: name, storeName: 'storeA', key: 'k' });
    const adapterB = indexedDBAdapter({ dbName: name, storeName: 'storeB', key: 'k' });

    const sA = makeStore();
    sA.collection<Todo>('todos').insert({ id: 'a', title: 'A', done: false });
    const pA = persist(sA, { adapter: adapterA });
    await pA.ready;
    await pA.flush();
    pA.stop();

    const sB = makeStore();
    sB.collection<Todo>('todos').insert({ id: 'b', title: 'B', done: false });
    const pB = persist(sB, { adapter: adapterB });
    await pB.ready;
    await pB.flush();
    pB.stop();

    const rA = makeStore();
    const prA = persist(rA, { adapter: adapterA });
    await prA.ready;
    expect(rA.collection<Todo>('todos').get('a')?.title).toBe('A');
    expect(rA.collection<Todo>('todos').get('b')).toBeUndefined();
    prA.stop();

    const rB = makeStore();
    const prB = persist(rB, { adapter: adapterB });
    await prB.ready;
    expect(rB.collection<Todo>('todos').get('b')?.title).toBe('B');
    expect(rB.collection<Todo>('todos').get('a')).toBeUndefined();
    prB.stop();
  });
});
