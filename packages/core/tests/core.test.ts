import { describe, expect, it, vi } from 'vitest';
import { createStore, type StoreOptions } from '../src';

type Todo = { id: string; title: string; done: boolean };

function setup(opts: StoreOptions = {}) {
  let n = 0;
  const store = createStore({ genId: () => `id${++n}`, now: () => 0, ...opts });
  const todos = store.collection<Todo>('todos');
  const add = (id: string) => todos.insert({ id, title: id, done: false });
  const ids = () => todos.all().map((t) => t.id).sort();
  return { store, todos, history: store.history, add, ids };
}

describe('log', () => {
  it('appends events in order, each pointing to its parent', () => {
    const { add, history } = setup();
    add('a');
    add('b');
    const log = history.log();
    expect(log.map((e) => e.seq)).toEqual([1, 2]);
    expect(log.map((e) => e.parent)).toEqual([0, 1]);
    expect(log.map((e) => e.type)).toEqual(['todos/insert', 'todos/insert']);
  });

  it('events are frozen and log() hands out a copy', () => {
    const { add, history } = setup();
    add('a');
    expect(Object.isFrozen(history.log()[0])).toBe(true);
    const copy = [...history.log()];
    copy.pop();
    expect(history.log()).toHaveLength(1);
  });
});

describe('derived state', () => {
  it('applies insert / update / remove', () => {
    const { add, todos } = setup();
    add('a');
    todos.update('a', { done: true });
    expect(todos.get('a')).toEqual({ id: 'a', title: 'a', done: true });
    todos.remove('a');
    expect(todos.get('a')).toBeUndefined();
    expect(todos.all()).toEqual([]);
  });

  it('generates an id when none is given', () => {
    const { todos } = setup();
    const id = todos.insert({ title: 'x', done: false });
    expect(todos.get(id)?.title).toBe('x');
  });

  it('throws on update/remove of a missing document, without logging', () => {
    const { todos, history } = setup();
    expect(() => todos.update('nope', { done: true })).toThrow(/does not exist/);
    expect(() => todos.remove('nope')).toThrow(/does not exist/);
    expect(history.log()).toHaveLength(0);
  });

  it('rejects invalid collection names', () => {
    const { store } = setup();
    expect(() => store.collection('a/b')).toThrow(/invalid collection name/);
  });

  it('shares structure: untouched documents keep their identity', () => {
    const { add, todos } = setup();
    add('a');
    add('b');
    const bBefore = todos.get('b');
    todos.update('a', { done: true });
    expect(todos.get('b')).toBe(bBefore);
  });

  it('all() keeps its identity until the collection changes', () => {
    const { add, todos } = setup();
    add('a');
    const first = todos.all();
    expect(todos.all()).toBe(first);
    add('b');
    expect(todos.all()).not.toBe(first);
  });
});

describe('undo / redo', () => {
  it('walks back and forth through the history', () => {
    const { add, todos, history, ids } = setup();
    add('a');
    add('b');
    todos.update('a', { done: true });

    history.undo();
    expect(todos.get('a')?.done).toBe(false);
    history.undo();
    expect(ids()).toEqual(['a']);
    history.redo();
    expect(ids()).toEqual(['a', 'b']);
    history.redo();
    expect(todos.get('a')?.done).toBe(true);
  });

  it('reports bounds and is a no-op at the edges', () => {
    const { add, history } = setup();
    expect(history.canUndo()).toBe(false);
    expect(history.undo()).toBe(false);
    add('a');
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);
    expect(history.redo()).toBe(false);
    history.undo();
    expect(history.canRedo()).toBe(true);
  });

  it('undo + new action keeps the abandoned future as another tip', () => {
    const { add, history, ids } = setup();
    add('a');
    add('b');
    history.undo();
    add('c');

    expect(ids()).toEqual(['a', 'c']);
    expect(history.canRedo()).toBe(false);
    expect(history.tips().map((t) => t.seq).sort()).toEqual([2, 3]);

    history.checkout(2);
    expect(ids()).toEqual(['a', 'b']);

    history.undo();
    history.redo();
    expect(history.head()).toBe(2);
    expect(ids()).toEqual(['a', 'b']);
  });

  it('never rewrites the log when undoing', () => {
    const { add, history } = setup();
    add('a');
    add('b');
    const before = history.log();
    history.undo();
    history.undo();
    expect(history.log()).toEqual(before);
  });
});

describe('batch / action', () => {
  it('undoes and redoes a whole action as one step, notifying once', () => {
    const { store, todos, history, ids } = setup();
    const addTwo = store.action('addTwo', () => {
      todos.insert({ id: 'x', title: 'x', done: false });
      todos.insert({ id: 'y', title: 'y', done: false });
    });
    todos.insert({ id: 'a', title: 'a', done: false });

    const listener = vi.fn();
    store.subscribe(listener);
    addTwo();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual(['a', 'x', 'y']);

    history.undo();
    expect(ids()).toEqual(['a']);
    history.redo();
    expect(ids()).toEqual(['a', 'x', 'y']);
  });

  it('keeps two consecutive batches as separate undo steps', () => {
    const { store, todos, history, ids } = setup();
    const one = (id: string) => store.batch(() => todos.insert({ id, title: id, done: false }));
    one('a');
    one('b');
    history.undo();
    expect(ids()).toEqual(['a']);
  });

  it('supports nested batches as a single step', () => {
    const { store, todos, history, ids } = setup();
    store.batch(() => {
      todos.insert({ id: 'a', title: 'a', done: false });
      store.batch(() => todos.insert({ id: 'b', title: 'b', done: false }));
    });
    history.undo();
    expect(ids()).toEqual([]);
  });
});

describe('time travel', () => {
  it('stateAt reads any point without moving the head', () => {
    const { add, todos, history } = setup();
    add('a');
    add('b');
    todos.update('a', { title: 'A' });

    expect(Object.keys(history.stateAt(0))).toEqual([]);
    expect(Object.keys(history.stateAt(1).todos)).toEqual(['a']);
    expect((history.stateAt(2).todos.a as Todo).title).toBe('a');
    expect((history.stateAt(3).todos.a as Todo).title).toBe('A');
    expect(history.head()).toBe(3);
  });

  it('rejects out-of-range seqs', () => {
    const { history } = setup();
    expect(() => history.stateAt(5)).toThrow(RangeError);
    expect(() => history.checkout(-1)).toThrow(RangeError);
  });
});

describe('snapshots', () => {
  function run(snapshotEvery: number) {
    const { todos, history, add } = setup({ snapshotEvery });
    for (let i = 0; i < 60; i++) {
      add(`t${i}`);
      if (i % 3 === 0) todos.update(`t${i}`, { done: true });
      if (i % 7 === 0 && i > 0) todos.remove(`t${i - 1}`);
    }
    return history;
  }

  it('produce exactly the same states as reducing from scratch', () => {
    const withSnaps = run(5);
    const without = run(1_000_000);
    const total = withSnaps.log().length;
    for (let seq = 0; seq <= total; seq++) {
      expect(withSnaps.stateAt(seq)).toEqual(without.stateAt(seq));
    }
  });

  it('are actually created', () => {
    expect(run(5).stats().snapshots).toBeGreaterThan(0);
    expect(run(1_000_000).stats().snapshots).toBe(0);
  });
});

describe('subscriptions', () => {
  it('notifies on changes, stops after unsubscribe', () => {
    const { store, add, history } = setup();
    const listener = vi.fn();
    const off = store.subscribe(listener);
    add('a');
    history.undo();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    add('b');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('keeps getState() referentially stable when nothing changes', () => {
    const { store, history } = setup();
    const listener = vi.fn();
    store.subscribe(listener);
    const s = store.getState();
    expect(history.undo()).toBe(false);
    expect(store.getState()).toBe(s);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('export / import', () => {
  it('round-trips log, head and the whole tree', () => {
    const a = setup();
    a.add('a');
    a.add('b');
    a.history.undo();
    a.add('c');

    const b = setup();
    b.history.import(a.history.export());

    expect(b.history.head()).toBe(a.history.head());
    expect(b.store.getState()).toEqual(a.store.getState());
    expect(b.history.tips()).toEqual(a.history.tips());

    b.history.checkout(2);
    expect(b.ids()).toEqual(['a', 'b']);
  });

  it('keeps working after an import', () => {
    const a = setup();
    a.add('a');
    a.add('b');
    const b = setup();
    b.history.import(a.history.export());
    b.history.undo();
    expect(b.ids()).toEqual(['a']);
    b.add('z');
    expect(b.history.log().at(-1)?.seq).toBe(3);
  });

  it('preserves redo target (preferred) across export and import', () => {
    const a = setup();
    a.add('a'); // seq 1
    a.add('b'); // seq 2
    a.history.undo(); // back to 1, preferred[1] = 2
    a.add('c'); // seq 3 (branching from 1)
    a.history.checkout(2);
    a.history.undo(); // back to 1, preferred[1] = 2

    const b = setup();
    b.history.import(a.history.export());
    expect(b.history.redo()).toBe(true);
    expect(b.history.head()).toBe(2);
    expect(b.ids()).toEqual(['a', 'b']);
  });

  it('rejects malformed logs', () => {
    const { history } = setup();
    expect(() => history.import('{"version":2}')).toThrow();
    expect(() => history.import('{"version":1,"head":0,"events":[{"seq":5,"parent":0}]}')).toThrow(/malformed/);
    expect(() => history.import('{"version":1,"head":9,"events":[]}')).toThrow(/head/);
  });
});
