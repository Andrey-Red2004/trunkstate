import { describe, expect, it, vi } from 'vitest';
import { createStore } from '../src';

type Todo = { id: string; title: string; done: boolean };

function makeStore() {
  let n = 0;
  let ts = 0;
  return createStore({ genId: () => `id${++n}`, now: () => ++ts });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('optimistic: confirm, reject, and notifications', () => {
  it('applies immediately over confirmed state and confirms atomically as one undo step', async () => {
    const store = makeStore();
    const todos = store.collection<Todo>('todos');
    todos.insert({ id: 'a', title: 'A', done: false });

    const d = deferred<string>();
    const vBefore = store.history.version();
    const seenStates: Array<{ pendingLen: number; done: boolean }> = [];
    const sListener = vi.fn(() => {
      seenStates.push({
        pendingLen: store.pending().length,
        done: Boolean((store.getState().todos.a as Todo | undefined)?.done),
      });
    });
    const hListener = vi.fn();
    store.subscribe(sListener);
    store.history.subscribe(hListener);

    const p = store.optimistic(
      (tx) => {
        const t = tx.collection<Todo>('todos');
        t.update('a', { done: true });
        t.insert({ id: 'b', title: 'B', done: false });
      },
      () => d.promise,
    );

    // Visible immediately in getState() & pending(), not in confirmedState or log
    expect(todos.get('a')?.done).toBe(true);
    expect(todos.get('b')?.title).toBe('B');
    expect((store.getConfirmedState().todos.a as Todo).done).toBe(false);
    expect(store.getConfirmedState().todos.b).toBeUndefined();
    expect(store.pending()).toHaveLength(1);
    expect(store.history.version()).toBe(vBefore);
    expect(hListener).not.toHaveBeenCalled();
    expect(sListener).toHaveBeenCalledTimes(1);

    d.resolve('ok');
    await expect(p).resolves.toBe('ok');

    // Single notification on confirm, no intermediate state without the change
    expect(sListener).toHaveBeenCalledTimes(2);
    expect(seenStates).toEqual([
      { pendingLen: 1, done: true },
      { pendingLen: 0, done: true },
    ]);
    expect(hListener).toHaveBeenCalledTimes(1);
    expect(store.pending()).toHaveLength(0);
    expect((store.getConfirmedState().todos.b as Todo).title).toBe('B');

    // Single undo reverts both ops
    expect(store.history.undo()).toBe(true);
    expect(todos.get('a')?.done).toBe(false);
    expect(todos.get('b')).toBeUndefined();
  });

  it('discards on async reject or synchronous commit throw without undoing other actions', async () => {
    const store = makeStore();
    const todos = store.collection<Todo>('todos');
    todos.insert({ id: 'a', title: 'A', done: false });
    todos.insert({ id: 'b', title: 'B', done: false });

    const d1 = deferred();
    const d2 = deferred();

    const p1 = store.optimistic(
      (tx) => tx.collection<Todo>('todos').update('a', { done: true }),
      () => d1.promise,
    );
    const p2 = store.optimistic(
      (tx) => tx.collection<Todo>('todos').update('b', { done: true }),
      () => d2.promise,
    );

    // Reject second while first is still pending -> removed immediately!
    d2.reject(new Error('fail-2'));
    await expect(p2).rejects.toThrow('fail-2');
    expect(store.pending()).toHaveLength(1);
    expect(todos.get('a')?.done).toBe(true);
    expect(todos.get('b')?.done).toBe(false);

    // Synchronous throw in commit -> also removed immediately
    const p3 = store.optimistic(
      (tx) => tx.collection<Todo>('todos').update('b', { title: 'B2' }),
      () => {
        throw new Error('sync-commit-err');
      },
    );
    await expect(p3).rejects.toThrow('sync-commit-err');
    expect(todos.get('b')?.title).toBe('B');
    expect(store.pending()).toHaveLength(1);

    d1.resolve();
    await p1;
    expect((store.getConfirmedState().todos.a as Todo).done).toBe(true);
  });
});

describe('optimistic: ordering, dependencies, and undo edge cases', () => {
  it('confirms in emission order even when server responds out of order', async () => {
    const store = makeStore();
    const todos = store.collection<Todo>('todos');
    todos.insert({ id: 'a', title: '0', done: false });

    const d1 = deferred();
    const d2 = deferred();
    const confirmedOrder: string[] = [];

    const p1 = store
      .optimistic(
        (tx) => tx.collection<Todo>('todos').update('a', { title: '1' }),
        () => d1.promise,
      )
      .then(() => confirmedOrder.push('1'));

    const p2 = store
      .optimistic(
        (tx) => tx.collection<Todo>('todos').update('a', { title: '2' }),
        () => d2.promise,
      )
      .then(() => confirmedOrder.push('2'));

    // d2 resolves first, but must wait for d1
    d2.resolve();
    await Promise.resolve();
    expect(confirmedOrder).toEqual([]);
    expect(store.pending()).toHaveLength(2);

    d1.resolve();
    await Promise.all([p1, p2]);
    expect(confirmedOrder).toEqual(['1', '2']);
    expect((store.getConfirmedState().todos.a as Todo).title).toBe('2');
  });

  it('rejects dependent B with clear error when A is rejected and B was confirmed', async () => {
    const store = makeStore();
    const d1 = deferred();
    const d2 = deferred();

    const p1 = store.optimistic(
      (tx) => tx.collection<Todo>('todos').insert({ id: 'temp', title: 'T', done: false }),
      () => d1.promise,
    );
    const p2 = store.optimistic(
      (tx) => tx.collection<Todo>('todos').update('temp', { done: true }),
      () => d2.promise,
    );

    // B confirms while A is pending, then A rejects
    d2.resolve();
    d1.reject(new Error('A-failed'));

    await expect(p1).rejects.toThrow('A-failed');
    await expect(p2).rejects.toThrow(/server confirmed.*could not be applied/i);
    expect(store.pending()).toHaveLength(0);
    expect(store.history.log()).toHaveLength(0);
  });

  it('rejects confirmation cleanly when undo removed the target document', async () => {
    const store = makeStore();
    const todos = store.collection<Todo>('todos');
    todos.insert({ id: 'a', title: 'A', done: false });

    const d = deferred();
    const p = store.optimistic(
      (tx) => tx.collection<Todo>('todos').update('a', { done: true }),
      () => d.promise,
    );

    // Undo removes 'a' from confirmed state while optimistic update is pending
    store.history.undo();
    expect(todos.get('a')).toBeUndefined();

    d.resolve();
    await expect(p).rejects.toThrow(/could not be applied/i);
    expect(store.history.log()).toHaveLength(1); // only the original insert
    expect(store.history.head()).toBe(0);
  });
});

describe('optimistic: guards, import, no-op, and stability', () => {
  it('blocks normal and branch writes on pending-only documents or reserved pending ids', async () => {
    const store = makeStore();
    const todos = store.collection<Todo>('todos');
    const d = deferred();

    const p = store.optimistic(
      (tx) => tx.collection<Todo>('todos').insert({ id: 'p1', title: 'Pending', done: false }),
      () => d.promise,
    );

    expect(() => todos.update('p1', { done: true })).toThrow(/pending optimistic/i);
    expect(() => todos.remove('p1')).toThrow(/pending optimistic/i);
    expect(() => todos.insert({ id: 'p1', title: 'Dup', done: false })).toThrow(/reserved by a pending/i);

    const b = store.history.branch('b');
    expect(() => b.collection<Todo>('todos').insert({ id: 'p1', title: 'Dup', done: false })).toThrow(
      /reserved by a pending/i,
    );

    d.resolve();
    await p;
  });

  it('rejects synchronous errors, async mutate, direct store/branch writes, and nested optimistic inside mutate', async () => {
    const store = makeStore();
    const todos = store.collection<Todo>('todos');
    const b = store.history.branch('b');

    await expect(
      store.optimistic(
        () => {
          throw new Error('boom');
        },
        () => Promise.resolve(),
      ),
    ).rejects.toThrow('boom');

    await expect(
      store.optimistic(
        (async () => {}) as unknown as () => void,
        () => Promise.resolve(),
      ),
    ).rejects.toThrow(/synchronous/i);

    await expect(
      store.optimistic(
        () => {
          todos.insert({ id: 'x', title: 'x', done: false });
        },
        () => Promise.resolve(),
      ),
    ).rejects.toThrow(/use tx instead/i);

    await expect(
      store.optimistic(
        () => {
          b.collection<Todo>('todos').insert({ id: 'y', title: 'y', done: false });
        },
        () => Promise.resolve(),
      ),
    ).rejects.toThrow(/use tx instead/i);

    await expect(
      store.optimistic(
        () => {
          void store.optimistic(() => {}, () => Promise.resolve());
        },
        () => Promise.resolve(),
      ),
    ).rejects.toThrow(/nested/i);

    expect(store.pending()).toHaveLength(0);
    expect(store.history.log()).toHaveLength(0);
  });

  it('skips commit() and resolves immediately when mutate emits no operations', async () => {
    const store = makeStore();
    const commit = vi.fn(() => Promise.resolve('nope'));
    const res = await store.optimistic(() => {}, commit);
    expect(res).toBeUndefined();
    expect(commit).not.toHaveBeenCalled();
  });

  it('discards pending actions on import() and ignores late commit responses', async () => {
    const store = makeStore();
    const exported = store.history.export();
    const d = deferred();

    void store.optimistic(
      (tx) => tx.collection<Todo>('todos').insert({ id: 'late', title: 'Late', done: false }),
      () => d.promise,
    );
    expect(store.pending()).toHaveLength(1);

    store.history.import(exported);
    expect(store.pending()).toHaveLength(0);
    expect(store.collection<Todo>('todos').get('late')).toBeUndefined();

    d.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.collection<Todo>('todos').get('late')).toBeUndefined();
    expect(store.history.log()).toHaveLength(0);
  });

  it('isolates throwing listeners on add, confirm, and reject without breaking subsequent actions', async () => {
    const onListenerError = vi.fn();
    let n = 0;
    let ts = 0;
    const store = createStore({
      genId: () => `id${++n}`,
      now: () => ++ts,
      onListenerError,
    });
    const todos = store.collection<Todo>('todos');
    todos.insert({ id: 'a', title: 'A', done: false });

    let mode: 'add' | 'confirm' | 'reject' | 'none' = 'add';
    const goodListener = vi.fn();
    store.subscribe(() => {
      if (mode !== 'none') throw new Error(`listener-boom-${mode}`);
    });
    store.subscribe(goodListener);

    // 1. Throw on add -> commit() still called, promise resolves
    const d1 = deferred<string>();
    const commit1 = vi.fn(() => d1.promise);
    const p1 = store.optimistic(
      (tx) => tx.collection<Todo>('todos').update('a', { done: true }),
      commit1,
    );
    expect(commit1).toHaveBeenCalledTimes(1);
    expect(goodListener).toHaveBeenCalledTimes(1);

    // 2. Throw on confirm -> promise still resolves
    mode = 'confirm';
    d1.resolve('ok-1');
    await expect(p1).resolves.toBe('ok-1');
    expect(goodListener).toHaveBeenCalledTimes(2);
    expect((store.getConfirmedState().todos.a as Todo).done).toBe(true);

    // 3. Throw on reject -> promise still rejects with commit's error
    mode = 'none';
    const d2 = deferred();
    const p2 = store.optimistic(
      (tx) => tx.collection<Todo>('todos').update('a', { title: 'B' }),
      () => d2.promise,
    );
    mode = 'reject';
    d2.reject(new Error('server-fail'));
    await expect(p2).rejects.toThrow('server-fail');
    expect(todos.get('a')?.title).toBe('A');

    // 4. Subsequent optimistic action confirms normally
    mode = 'none';
    const p3 = store.optimistic(
      (tx) => tx.collection<Todo>('todos').update('a', { title: 'C' }),
      () => Promise.resolve('ok-3'),
    );
    await expect(p3).resolves.toBe('ok-3');
    expect((store.getConfirmedState().todos.a as Todo).title).toBe('C');
    expect(onListenerError).toHaveBeenCalledTimes(3);
  });

  it('guards against a throwing onListenerError via queueMicrotask without breaking optimistic()', async () => {
    const scheduled: Array<() => void> = [];
    const qSpy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((cb) => {
      scheduled.push(cb);
    });

    try {
      const store = createStore({
        onListenerError: () => {
          throw new Error('handler-boom');
        },
      });
      store.collection<Todo>('todos').insert({ id: 'a', title: 'A', done: false });
      store.subscribe(() => {
        throw new Error('listener-boom');
      });

      const commit = vi.fn(() => Promise.resolve('done'));
      const res = await store.optimistic(
        (tx) => tx.collection<Todo>('todos').update('a', { done: true }),
        commit,
      );

      expect(res).toBe('done');
      expect(commit).toHaveBeenCalledTimes(1);
      expect(scheduled.length).toBeGreaterThanOrEqual(2);
      expect(() => scheduled[0]()).toThrow('handler-boom');
    } finally {
      qSpy.mockRestore();
    }
  });
});
