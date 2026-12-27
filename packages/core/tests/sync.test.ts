import { describe, expect, it, vi } from 'vitest';
import {
  createStore,
  createSync,
  memoryAdapter,
  memoryServer,
  persist,
  type Store,
} from '../src';

type Todo = { id: string; title: string; done: boolean; count?: number };

function makeClient(name: string) {
  let n = 0;
  let ts = 0;
  const store = createStore({
    genId: () => `${name}-${++n}-${Math.random().toString(36).slice(2, 8)}`,
    now: () => ++ts,
  });
  const todos = store.collection<Todo>('todos', {
    merge: { done: 'or', count: 'sum', title: 'last-write-wins' },
  });
  return { store, todos };
}

function expectSameState(a: Store, b: Store) {
  expect(a.getConfirmedState()).toEqual(b.getConfirmedState());
}

describe('sync: convergence, offline/reconnect, and idempotency', () => {
  it('converges two clients after concurrent and sequential edits', async () => {
    const server = memoryServer();
    const a = makeClient('A');
    const b = makeClient('B');
    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A' });
    const syncB = createSync(b.store, { transport: server.transport(), clientId: 'B' });

    a.todos.insert({ id: '1', title: 'from-A', done: false, count: 0 });
    await syncA.now();
    await syncB.now();

    expect(b.todos.get('1')).toEqual({ id: '1', title: 'from-A', done: false, count: 0 });

    // Offline / concurrent edits
    a.todos.update('1', { title: 'A-title' });
    b.todos.insert({ id: '2', title: 'from-B', done: true, count: 5 });

    await syncA.now();
    await syncB.now();
    await syncA.now();

    expect(a.todos.get('1')?.title).toBe('A-title');
    expect(b.todos.get('1')?.title).toBe('A-title');
    expect(a.todos.get('2')?.title).toBe('from-B');
    expectSameState(a.store, b.store);

    syncA.stop();
    syncB.stop();
  });

  it('works offline, preserves outbox on network failure, and syncs on reconnect', async () => {
    const server = memoryServer();
    const onError = vi.fn();
    const a = makeClient('A');
    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A', onError });

    server.setOnline(false);
    a.todos.insert({ id: '1', title: 'offline', done: false });
    expect(syncA.status().pending).toBe(1);

    await syncA.now();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(syncA.status().lastError).toBeTruthy();
    expect(syncA.status().pending).toBe(1);
    expect(a.todos.get('1')?.title).toBe('offline');

    server.setOnline(true);
    await syncA.now();
    expect(syncA.status().lastError).toBeNull();
    expect(syncA.status().pending).toBe(0);
    expect(syncA.status().cursor).toBe(1);

    syncA.stop();
  });

  it('is idempotent when push response is lost after server applied the mutation', async () => {
    const server = memoryServer();
    const a = makeClient('A');
    const b = makeClient('B');
    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A' });
    const syncB = createSync(b.store, { transport: server.transport(), clientId: 'B' });

    a.todos.insert({ id: '1', title: 'init', done: false, count: 0 });
    await syncA.now();

    a.todos.update('1', { count: 5 });
    server.dropNextResponse(); // server applies +5, but response is lost!
    await syncA.now();
    expect(syncA.status().pending).toBe(1); // still in outbox

    // Retry push: server recognizes mutationId and does NOT apply +5 twice
    await syncA.now();
    expect(syncA.status().pending).toBe(0);

    await syncB.now();
    expect(b.todos.get('1')?.count).toBe(5);
    syncA.stop();
    syncB.stop();
  });
});

describe('sync: conflict rules (or, sum, delete vs update, duplicate insert)', () => {
  it('applies OR only when ANOTHER clientId modified the field after baseVersion (sequential same-client uncheck works)', async () => {
    const server = memoryServer();
    const a = makeClient('A');
    const b = makeClient('B');
    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A' });
    const syncB = createSync(b.store, { transport: server.transport(), clientId: 'B' });

    a.todos.insert({ id: '1', title: 't', done: false });
    await syncA.now();
    await syncB.now();

    // Sequential edits by A offline: true then false -> NOT concurrent with another client!
    a.todos.update('1', { done: true });
    a.todos.update('1', { done: false });
    await syncA.now();
    await syncB.now();
    expect(b.todos.get('1')?.done).toBe(false);

    // Concurrent edits by A (true) and B (false) -> OR combines to true, and pull returns effective op (true)
    a.todos.update('1', { done: true });
    b.todos.update('1', { done: false });
    await syncA.now();
    await syncB.now();
    await syncA.now();

    expect(a.todos.get('1')?.done).toBe(true);
    expect(b.todos.get('1')?.done).toBe(true);
    syncA.stop();
    syncB.stop();
  });

  it('merges concurrent sum deltas without expected even on undo/redo/checkout', async () => {
    const server = memoryServer();
    const a = makeClient('A');
    const b = makeClient('B');
    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A' });
    const syncB = createSync(b.store, { transport: server.transport(), clientId: 'B' });

    a.todos.insert({ id: '1', title: 'c', done: false, count: 10 });
    await syncA.now();
    await syncB.now();

    a.todos.update('1', { count: 13 }); // +3
    a.store.history.undo(); // -3 (delta, no expected)
    b.todos.update('1', { count: 15 }); // +5

    await syncA.now();
    await syncB.now();
    await syncA.now();

    expect(a.todos.get('1')?.count).toBe(15);
    expect(b.todos.get('1')?.count).toBe(15);
    syncA.stop();
    syncB.stop();
  });

  it('ignores and reports update on deleted doc and duplicate insert without overwriting', async () => {
    const server = memoryServer();
    const onErrorA = vi.fn();
    const onErrorB = vi.fn();
    const a = makeClient('A');
    const b = makeClient('B');
    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A', onError: onErrorA });
    const syncB = createSync(b.store, { transport: server.transport(), clientId: 'B', onError: onErrorB });

    a.todos.insert({ id: '1', title: 'base', done: false });
    await syncA.now();
    await syncB.now();

    // A deletes '1', B updates '1' -> B's update is ignored and reported, doc stays deleted
    a.todos.remove('1');
    b.todos.update('1', { title: 'zombie' });
    await syncA.now();
    await syncB.now();
    await syncA.now();

    expect(a.todos.get('1')).toBeUndefined();
    expect(b.todos.get('1')).toBeUndefined();
    expect(onErrorB).toHaveBeenCalled();

    // Duplicate insert on same id -> B's insert ignored and reported, A's doc preserved
    a.todos.insert({ id: 'dup', title: 'winner', done: false });
    b.todos.insert({ id: 'dup', title: 'loser', done: true });
    await syncA.now();
    await syncB.now();
    await syncA.now();

    expect(a.todos.get('dup')?.title).toBe('winner');
    expect(b.todos.get('dup')?.title).toBe('winner');
    syncA.stop();
    syncB.stop();
  });
});

describe('sync: remote barrier, expected on undo/redo/checkout, catch-up, persist, and serialization', () => {
  it('moves remoteBarrierSeq only on remote changes from others and blocks undo & checkout across it while stateAt stays free', async () => {
    const server = memoryServer();
    const a = makeClient('A');
    const b = makeClient('B');
    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A' });
    const syncB = createSync(b.store, { transport: server.transport(), clientId: 'B' });

    a.todos.insert({ id: '1', title: 'A1', done: false }); // seq 1
    await syncA.now(); // echo only -> barrier should NOT block A's own seq 1
    expect(a.store.history.canUndo()).toBe(true);

    b.todos.insert({ id: '2', title: 'B1', done: false });
    await syncB.now();
    await syncA.now(); // remote change from B -> barrier set!

    expect(a.store.history.canUndo()).toBe(false);
    expect(a.store.history.undo()).toBe(false);
    expect(() => a.store.history.checkout(1)).toThrow(/barrier/i);
    expect((a.store.history.stateAt(1).todos['1'] as Todo).title).toBe('A1');

    // Local edit after barrier CAN be undone up to barrier
    a.todos.update('1', { title: 'A2' });
    expect(a.store.history.canUndo()).toBe(true);
    expect(a.store.history.undo()).toBe(true);
    expect(a.todos.get('1')?.title).toBe('A1');
    expect(a.store.history.canUndo()).toBe(false);

    syncA.stop();
    syncB.stop();
  });

  it('sends expected values on undo/redo/checkout so stale undo is ignored and client converges to server', async () => {
    const server = memoryServer();
    const onErrorA = vi.fn();
    const a = makeClient('A');
    const b = makeClient('B');
    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A', onError: onErrorA });
    const syncB = createSync(b.store, { transport: server.transport(), clientId: 'B' });

    a.todos.insert({ id: '1', title: 'v1', done: false });
    await syncA.now();
    a.todos.update('1', { title: 'v2' });
    await syncA.now();
    await syncB.now();

    // B updates title to 'v3' on server; A undoes 'v2' -> 'v1' (expected 'v2')
    b.todos.update('1', { title: 'v3' });
    await syncB.now();
    a.store.history.undo();
    await syncA.now();

    expect(onErrorA).toHaveBeenCalled();
    expect(a.todos.get('1')?.title).toBe('v3');
    expect(b.todos.get('1')?.title).toBe('v3');
    syncA.stop();
    syncB.stop();
  });

  it('catches up edits made before createSync() and increments history.version() on outbox/cursor changes', async () => {
    const server = memoryServer();
    const a = makeClient('A');
    a.todos.insert({ id: 'pre', title: 'before-sync', done: false });

    const syncA = createSync(a.store, { transport: server.transport(), clientId: 'A' });
    expect(syncA.status().pending).toBe(1);

    const vBefore = a.store.history.version();
    await syncA.now();
    expect(a.store.history.version()).toBeGreaterThan(vBefore);
    expect(syncA.status().pending).toBe(0);
    expect(syncA.status().cursor).toBe(1);

    syncA.stop();
  });

  it('persists outbox, cursor, and remoteBarrierSeq together and survives reload', async () => {
    const server = memoryServer();
    const adapter = memoryAdapter();

    const a1 = makeClient('A');
    const p1 = persist(a1.store, { adapter, debounceMs: 5 });
    await p1.ready;

    const b = makeClient('B');
    const syncB = createSync(b.store, { transport: server.transport(), clientId: 'B' });
    b.todos.insert({ id: 'remote', title: 'R', done: false });
    await syncB.now();

    const syncA1 = createSync(a1.store, { transport: server.transport(), clientId: 'A' });
    await syncA1.now(); // pulls remote -> sets barrier

    server.setOnline(false);
    a1.todos.insert({ id: 'local', title: 'L', done: false });
    await p1.flush();
    syncA1.stop();
    p1.stop();

    // Reload in new store
    const a2 = makeClient('A');
    const p2 = persist(a2.store, { adapter, debounceMs: 5 });
    await p2.ready;
    expect(a2.store.history.canUndo()).toBe(true); // can undo 'local', but not past barrier
    a2.store.history.undo();
    expect(a2.store.history.canUndo()).toBe(false); // barrier preserved!
    a2.store.history.redo();

    const syncA2 = createSync(a2.store, { transport: server.transport(), clientId: 'A' });
    expect(syncA2.status().pending).toBe(1);
    server.setOnline(true);
    await syncA2.now();
    await syncB.now();

    expectSameState(a2.store, b.store);
    syncA2.stop();
    syncB.stop();
    p2.stop();
  });

  it('serializes sync.now() and keeps mutations written during an in-flight push', async () => {
    const baseServer = memoryServer();
    const baseTransport = baseServer.transport();
    let releasePush!: () => void;
    let firstPush = true;

    const slowTransport = {
      push: async (m: Parameters<typeof baseTransport.push>[0]) => {
        if (firstPush) {
          firstPush = false;
          await new Promise<void>((r) => { releasePush = r; });
        }
        return baseTransport.push(m);
      },
      pull: baseTransport.pull,
    };

    const a = makeClient('A');
    const syncA = createSync(a.store, { transport: slowTransport, clientId: 'A' });

    a.todos.insert({ id: '1', title: 'first', done: false });
    const inFlight = syncA.now();
    // Concurrent now() should NOT run in parallel
    const secondNow = syncA.now();

    // Write another mutation while push is in flight
    a.todos.insert({ id: '2', title: 'second', done: false });

    releasePush();
    await Promise.all([inFlight, secondNow]);

    // '2' must still be in outbox (or synced in secondNow, never lost!)
    await syncA.now();
    expect(syncA.status().pending).toBe(0);
    const b = makeClient('B');
    const syncB = createSync(b.store, { transport: baseServer.transport(), clientId: 'B' });
    await syncB.now();
    expectSameState(a.store, b.store);
    syncA.stop();
    syncB.stop();
  });
});

describe('sync: seeded fuzzing convergence', () => {
  it('converges all clients to identical state across seeded random operations', async () => {
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const server = memoryServer();
    const clients = [makeClient('C1'), makeClient('C2'), makeClient('C3')].map((c, idx) => ({
      ...c,
      sync: createSync(c.store, { transport: server.transport(), clientId: `C${idx + 1}` }),
    }));

    const ids = ['t1', 't2', 't3', 't4'];
    for (let step = 0; step < 60; step++) {
      const c = clients[Math.floor(rand() * clients.length)];
      const id = ids[Math.floor(rand() * ids.length)];
      const op = rand();

      if (op < 0.25) {
        if (!c.todos.get(id)) {
          c.todos.insert({ id, title: `title-${step}`, done: rand() < 0.5, count: 0 });
        }
      } else if (op < 0.65) {
        const doc = c.todos.get(id);
        if (doc) {
          const patch: Partial<Todo> = {};
          if (rand() < 0.5) patch.title = `u-${step}`;
          if (rand() < 0.5) patch.done = rand() < 0.5;
          if (rand() < 0.5) patch.count = (doc.count ?? 0) + 1;
          if (Object.keys(patch).length > 0) c.todos.update(id, patch);
        }
      } else if (op < 0.75) {
        if (c.todos.get(id)) c.todos.remove(id);
      } else if (op < 0.85) {
        c.store.history.undo();
      } else {
        await c.sync.now();
      }
    }

    // Final sync round for all clients
    for (const c of clients) await c.sync.now();
    for (const c of clients) await c.sync.now();

    expectSameState(clients[0].store, clients[1].store);
    expectSameState(clients[1].store, clients[2].store);
    for (const c of clients) c.sync.stop();
  });

  it('does not duplicate sum deltas when push succeeds, pull fails, and client reloads after another write', async () => {
    const server = memoryServer();
    const baseTransport = server.transport();
    let failPull = false;
    const transport = {
      push: baseTransport.push,
      pull: async (since: number) => {
        if (failPull) throw new Error('pull-network-error');
        return baseTransport.pull(since);
      },
    };

    const a1 = makeClient('A');
    const syncA1 = createSync(a1.store, { transport, clientId: 'A', onError: () => {} });
    a1.todos.insert({ id: '1', title: 'base', done: false, count: 0 });
    await syncA1.now();

    a1.todos.update('1', { count: 5 }); // +5 sum delta
    failPull = true;
    await syncA1.now(); // push succeeds, pull fails!

    a1.todos.update('1', { title: 'after-failed-pull' });
    const exported = a1.store.history.export();
    syncA1.stop();

    // Reload into new store
    const a2 = makeClient('A');
    a2.store.history.import(exported);
    failPull = false;
    const syncA2 = createSync(a2.store, { transport, clientId: 'A' });
    await syncA2.now();

    expect(a2.todos.get('1')?.count).toBe(5);
    expect(a2.todos.get('1')?.title).toBe('after-failed-pull');
    syncA2.stop();
  });

  it('converges with exact expected sum across seeded fuzzing with reloads and pull failures', async () => {
    let seed = 4242;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const server = memoryServer();
    const baseTransport = server.transport();
    let failPull = false;
    const transport = {
      push: baseTransport.push,
      pull: async (since: number) => {
        if (failPull) throw new Error('flaky-pull');
        return baseTransport.pull(since);
      },
    };

    const clients = [makeClient('C1'), makeClient('C2')].map((c, idx) => ({
      ...c,
      id: `C${idx + 1}`,
      sync: createSync(c.store, { transport, clientId: `C${idx + 1}`, onError: () => {} }),
    }));

    // Seed initial doc so sum deltas accumulate cleanly
    clients[0].todos.insert({ id: 'counter', title: 'c', done: false, count: 0 });
    await clients[0].sync.now();
    await clients[1].sync.now();

    let expectedTotal = 0;

    for (let step = 0; step < 50; step++) {
      const idx = Math.floor(rand() * clients.length);
      const c = clients[idx];
      const op = rand();

      if (op < 0.45) {
        const cur = c.todos.get('counter');
        if (cur) {
          const delta = Math.floor(rand() * 5) + 1;
          c.todos.update('counter', { count: (cur.count ?? 0) + delta });
          expectedTotal += delta;
        }
      } else if (op < 0.55) {
        // Reload client via export/import
        const snap = c.store.history.export();
        c.sync.stop();
        const fresh = makeClient(c.id);
        fresh.store.history.import(snap);
        c.store = fresh.store;
        c.todos = fresh.todos;
        c.sync = createSync(c.store, { transport, clientId: c.id, onError: () => {} });
      } else if (op < 0.8) {
        failPull = rand() < 0.4;
        await c.sync.now();
        failPull = false;
      } else {
        c.todos.update('counter', { title: `t-${step}` });
      }
    }

    failPull = false;
    for (const c of clients) await c.sync.now();
    for (const c of clients) await c.sync.now();

    expectSameState(clients[0].store, clients[1].store);
    expect(clients[0].todos.get('counter')?.count).toBe(expectedTotal);
    for (const c of clients) c.sync.stop();
  });
});
