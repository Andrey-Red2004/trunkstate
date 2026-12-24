import { describe, expect, it, vi } from 'vitest';
import {
  MergeConflictError,
  ROOT,
  createStore,
  type CollectionOptions,
  type StoreOptions,
} from '../src';

type Todo = { id: string; title: string; done: boolean; count?: number };

function setup(opts: StoreOptions = {}, colOpts?: CollectionOptions) {
  let idSeq = 0;
  let clock = 0;
  const store = createStore({
    genId: () => `id${++idSeq}`,
    now: () => ++clock,
    ...opts,
  });
  const todos = store.collection<Todo>('todos', colOpts);
  return { store, todos, history: store.history };
}

describe('branches: isolation and lifecycle', () => {
  it('isolates branch writes from main and subsequent main writes from branch', () => {
    const { store, todos, history } = setup();
    todos.insert({ id: 'a', title: 'base', done: false });

    const listener = vi.fn();
    store.subscribe(listener);

    const draft = history.branch('feature');
    expect(draft.name).toBe('feature');
    expect(draft.status()).toBe('open');

    const dtodos = draft.collection<Todo>('todos');
    dtodos.update('a', { title: 'in-branch' });
    dtodos.insert({ id: 'b', title: 'only-branch', done: false });

    // Branch writes do not notify main subscribers or change main state
    expect(listener).not.toHaveBeenCalled();
    expect(todos.get('a')?.title).toBe('base');
    expect(todos.get('b')).toBeUndefined();

    // Subsequent main writes are not visible in the branch
    todos.insert({ id: 'c', title: 'only-main', done: false });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(dtodos.get('c')).toBeUndefined();
    expect(dtodos.get('a')?.title).toBe('in-branch');
  });

  it('defaults branch name to its id when omitted', () => {
    const { history } = setup();
    const b = history.branch();
    expect(b.name).toBe(b.id);
    expect(history.branches().map((x) => x.id)).toEqual([b.id]);
    expect(history.getBranch(b.id)).toBe(b);
    expect(history.getBranch('missing')).toBeUndefined();
  });

  it('keeps tips() and redo isolated to main, while checkout on branch allows branch redo', () => {
    const { todos, history } = setup();
    expect(history.tips()).toEqual([{ seq: ROOT, depth: 0 }]);

    todos.insert({ id: 'a', title: 'a', done: false }); // seq 1
    const b = history.branch('b');
    const bt = b.collection<Todo>('todos');
    bt.insert({ id: 'b1', title: 'b1', done: false }); // seq 2 (branch)
    bt.insert({ id: 'b2', title: 'b2', done: false }); // seq 3 (branch)

    // Main tips only include main leaf (seq 1)
    expect(history.tips()).toEqual([{ seq: 1, depth: 1 }]);
    expect(history.canRedo()).toBe(false);

    // Checkout onto branch seq 2: redo can follow branch lane to seq 3
    history.checkout(2);
    expect(history.canRedo()).toBe(true);
    expect(history.redo()).toBe(true);
    expect(history.head()).toBe(3);
  });

  it('discard leaves log and main intact, discards open children, and blocks further ops', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'a', done: false });

    const parent = history.branch('parent');
    parent.collection<Todo>('todos').update('a', { title: 'p' });
    const child = parent.branch('child');
    child.collection<Todo>('todos').update('a', { title: 'c' });

    const logLenBefore = history.log().length;
    parent.discard();

    expect(parent.status()).toBe('discarded');
    expect(child.status()).toBe('discarded');
    expect(history.log()).toHaveLength(logLenBefore);
    expect(todos.get('a')?.title).toBe('a');

    expect(() => parent.collection<Todo>('todos').update('a', { done: true })).toThrow();
    expect(() => parent.merge()).toThrow();
    expect(() => parent.branch('x')).toThrow();
    expect(() => child.merge()).toThrow();
  });

  it('prevents merging the same branch twice', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'a', done: false });
    const b = history.branch('b');
    b.collection<Todo>('todos').update('a', { done: true });

    expect(b.merge()).toEqual({ applied: 1, conflicts: [] });
    expect(b.status()).toBe('merged');
    expect(() => b.merge()).toThrow();
  });
});

describe('merge: clean, undoable, nested, and ancestry', () => {
  it('merges without conflicts as a single undo/redo step and single notification', () => {
    const { store, todos, history } = setup();
    todos.insert({ id: 'a', title: 'a', done: false });

    const b = history.branch('b');
    const bt = b.collection<Todo>('todos');
    bt.update('a', { done: true });
    bt.insert({ id: 'b', title: 'b', done: false });

    const listener = vi.fn();
    store.subscribe(listener);

    const res = b.merge();
    expect(res).toEqual({ applied: 2, conflicts: [] });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(todos.get('a')?.done).toBe(true);
    expect(todos.get('b')?.title).toBe('b');

    expect(history.undo()).toBe(true);
    expect(todos.get('a')?.done).toBe(false);
    expect(todos.get('b')).toBeUndefined();

    expect(history.redo()).toBe(true);
    expect(todos.get('a')?.done).toBe(true);
    expect(todos.get('b')?.title).toBe('b');
  });

  it('merges distinct fields of the same document and skips identical values', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'init', done: false });
    todos.insert({ id: 'x', title: 'same', done: false });

    const b = history.branch('b');
    b.collection<Todo>('todos').update('a', { done: true });
    b.collection<Todo>('todos').update('x', { title: 'same' }); // identical to main

    todos.update('a', { title: 'main-title' });

    const res = b.merge();
    expect(res).toEqual({ applied: 1, conflicts: [] });
    expect(todos.get('a')).toEqual({ id: 'a', title: 'main-title', done: true });
    expect(todos.get('x')?.title).toBe('same');
  });

  it('supports nested branches merging child -> parent -> main', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'init', done: false });

    const parent = history.branch('parent');
    parent.collection<Todo>('todos').update('a', { title: 'from-parent' });

    const child = parent.branch('child');
    child.collection<Todo>('todos').update('a', { done: true });

    const r1 = child.merge();
    expect(r1).toEqual({ applied: 1, conflicts: [] });
    expect(todos.get('a')).toEqual({ id: 'a', title: 'init', done: false });
    expect(parent.getState().todos.a).toEqual({ id: 'a', title: 'from-parent', done: true });

    const r2 = parent.merge();
    expect(r2.applied).toBe(2);
    expect(todos.get('a')).toEqual({ id: 'a', title: 'from-parent', done: true });
  });

  it('blocks merging child if parent is no longer open', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'init', done: false });
    const parent = history.branch('parent');
    const child = parent.branch('child');
    child.collection<Todo>('todos').update('a', { done: true });

    parent.merge(); // parent is now 'merged' (empty merge)
    expect(() => child.merge()).toThrow(/parent is not open/);
  });

  it('follows ancestry when main was undone past the fork point', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'v1', done: false }); // seq 1
    todos.update('a', { title: 'v2' }); // seq 2

    const b = history.branch('b');
    b.collection<Todo>('todos').update('a', { done: true }); // seq 3 (parent 2)

    history.undo(); // main head back to seq 1
    expect(todos.get('a')?.title).toBe('v1');

    const res = b.merge();
    expect(res.conflicts).toEqual([]);
    expect(todos.get('a')).toEqual({ id: 'a', title: 'v2', done: true });
  });
});

describe('merge: conflict rules and policies', () => {
  it('resolves last-write-wins in both directions', () => {
    // Case 1: theirs newer wins
    const s1 = setup({}, { merge: { title: 'last-write-wins' } });
    s1.todos.insert({ id: 'a', title: 'base', done: false });
    const b1 = s1.history.branch('b1');
    s1.todos.update('a', { title: 'ours-older' });
    b1.collection<Todo>('todos').update('a', { title: 'theirs-newer' });

    const r1 = b1.merge();
    expect(s1.todos.get('a')?.title).toBe('theirs-newer');
    expect(r1.conflicts).toEqual([
      { collection: 'todos', id: 'a', field: 'title', kind: 'field', resolution: 'theirs' },
    ]);

    // Case 2: ours newer wins
    const s2 = setup({}, { merge: { title: 'last-write-wins' } });
    s2.todos.insert({ id: 'a', title: 'base', done: false });
    const b2 = s2.history.branch('b2');
    b2.collection<Todo>('todos').update('a', { title: 'theirs-older' });
    s2.todos.update('a', { title: 'ours-newer' });

    const r2 = b2.merge();
    expect(s2.todos.get('a')?.title).toBe('ours-newer');
    expect(r2.applied).toBe(0);
    expect(r2.conflicts).toEqual([
      { collection: 'todos', id: 'a', field: 'title', kind: 'field', resolution: 'ours' },
    ]);
  });

  it('resolves "or" rule', () => {
    const { todos, history } = setup({}, { merge: { done: 'or' } });
    todos.insert({ id: 'a', title: 'a', done: false });
    const b = history.branch('b');

    b.collection<Todo>('todos').update('a', { done: true }); // older
    todos.update('a', { done: false }); // newer, but OR keeps true

    const res = b.merge();
    expect(todos.get('a')?.done).toBe(true);
    expect(res.conflicts).toEqual([
      { collection: 'todos', id: 'a', field: 'done', kind: 'field', resolution: 'or' },
    ]);
  });

  it('resolves "sum" rule using delta semantics across multiple branch writes', () => {
    const { todos, history } = setup({}, { merge: { count: 'sum' } });
    todos.insert({ id: 'a', title: 'a', done: false, count: 10 });
    const b = history.branch('b');
    const bt = b.collection<Todo>('todos');

    bt.update('a', { count: 13 }); // +3
    bt.update('a', { count: 18 }); // +5 (total branch delta = +8)
    todos.update('a', { count: 15 }); // main +5

    const res = b.merge();
    expect(todos.get('a')?.count).toBe(23); // 10 + 5 + 8
    expect(res.conflicts).toHaveLength(2);
    expect(res.conflicts.every((c) => c.resolution === 'sum')).toBe(true);
  });

  it('evaluates merge rules lazily at merge time regardless of collection creation order', () => {
    let idSeq = 0;
    let clock = 0;
    const store = createStore({ genId: () => `id${++idSeq}`, now: () => ++clock });
    const todos = store.collection<Todo>('todos'); // no rules yet
    todos.insert({ id: 'a', title: 'a', done: false });

    const b = store.history.branch('b');
    b.collection<Todo>('todos').update('a', { done: true });
    todos.update('a', { done: false });

    // Register rule after branch creation & edits
    store.collection<Todo>('todos', { merge: { done: 'or' } });

    const res = b.merge();
    expect(todos.get('a')?.done).toBe(true);
    expect(res.conflicts[0]?.resolution).toBe('or');
  });

  it('supports atomic onConflict: "error" policy and allows retrying with last-write-wins', () => {
    const { todos, history } = setup({ onConflict: 'error' });
    todos.insert({ id: 'a', title: 'base', done: false });

    const b = history.branch('b');
    b.collection<Todo>('todos').update('a', { title: 'theirs' });
    todos.update('a', { title: 'ours' });

    const headBefore = history.head();
    let caught: unknown;
    try {
      b.merge();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MergeConflictError);
    expect((caught as MergeConflictError).conflicts).toEqual([
      { collection: 'todos', id: 'a', field: 'title', kind: 'field', resolution: 'unresolved' },
    ]);
    // Atomic: nothing written, branch still open
    expect(history.head()).toBe(headBefore);
    expect(todos.get('a')?.title).toBe('ours');
    expect(b.status()).toBe('open');

    // Retry with override policy
    const retry = b.merge({ onConflict: 'last-write-wins' });
    expect(retry.conflicts[0]?.resolution).toBe('ours');
    expect(b.status()).toBe('merged');
  });
});

describe('merge: whole-document conflicts', () => {
  it('handles update-vs-remove when branch update is newer (revives doc)', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'base', done: false });

    const b = history.branch('b');
    todos.remove('a'); // older
    b.collection<Todo>('todos').update('a', { title: 'revived' }); // newer

    const res = b.merge();
    expect(todos.get('a')).toEqual({ id: 'a', title: 'revived', done: false });
    expect(res.conflicts).toEqual([
      { collection: 'todos', id: 'a', field: null, kind: 'update-vs-remove', resolution: 'theirs' },
    ]);
  });

  it('handles update-vs-remove when main remove is newer (stays removed)', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'base', done: false });

    const b = history.branch('b');
    b.collection<Todo>('todos').update('a', { title: 'theirs' }); // older
    todos.remove('a'); // newer

    const res = b.merge();
    expect(todos.get('a')).toBeUndefined();
    expect(res.conflicts).toEqual([
      { collection: 'todos', id: 'a', field: null, kind: 'update-vs-remove', resolution: 'ours' },
    ]);
  });

  it('handles remove-vs-update in both directions', () => {
    // Branch remove is newer
    const s1 = setup();
    s1.todos.insert({ id: 'a', title: 'base', done: false });
    const b1 = s1.history.branch('b1');
    s1.todos.update('a', { title: 'updated' }); // older
    b1.collection<Todo>('todos').remove('a'); // newer

    const r1 = b1.merge();
    expect(s1.todos.get('a')).toBeUndefined();
    expect(r1.conflicts).toEqual([
      { collection: 'todos', id: 'a', field: null, kind: 'remove-vs-update', resolution: 'theirs' },
    ]);

    // Main update is newer
    const s2 = setup();
    s2.todos.insert({ id: 'a', title: 'base', done: false });
    const b2 = s2.history.branch('b2');
    b2.collection<Todo>('todos').remove('a'); // older
    s2.todos.update('a', { title: 'kept' }); // newer

    const r2 = b2.merge();
    expect(s2.todos.get('a')?.title).toBe('kept');
    expect(r2.conflicts).toEqual([
      { collection: 'todos', id: 'a', field: null, kind: 'remove-vs-update', resolution: 'ours' },
    ]);
  });

  it('does not treat removing an already-removed document as a conflict', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'a', title: 'base', done: false });

    const b = history.branch('b');
    b.collection<Todo>('todos').remove('a');
    todos.remove('a');

    const res = b.merge();
    expect(res).toEqual({ applied: 0, conflicts: [] });
  });

  it('treats inserting an existing id as field-by-field merge', () => {
    const { todos, history } = setup();
    const b = history.branch('b');

    todos.insert({ id: 'a', title: 'ours', done: false });
    b.collection<Todo>('todos').insert({ id: 'a', title: 'theirs', done: true });

    const res = b.merge();
    expect(todos.get('a')).toEqual({ id: 'a', title: 'theirs', done: true });
    expect(res.conflicts).toHaveLength(2);
  });
});

describe('export / import v2 and v1 compatibility', () => {
  it('round-trips version 2 log including branches and statuses', () => {
    const a = setup();
    a.todos.insert({ id: 'x', title: 'x', done: false });
    const b1 = a.history.branch('feat');
    b1.collection<Todo>('todos').update('x', { title: 'feat-x' });
    const b2 = a.history.branch('dropped');
    b2.discard();

    const exported = a.history.export();
    expect(JSON.parse(exported).version).toBe(2);

    const b = setup();
    b.history.import(exported);

    expect(b.history.branches()).toEqual(a.history.branches());
    const liveB1 = b.history.getBranch(b1.id)!;
    expect(liveB1.status()).toBe('open');
    expect((liveB1.collection<Todo>('todos').get('x') as Todo).title).toBe('feat-x');

    liveB1.merge();
    expect(b.todos.get('x')?.title).toBe('feat-x');
  });

  it('still imports version 1 logs', () => {
    const v1 = JSON.stringify({
      version: 1,
      head: 1,
      events: [
        { seq: 1, id: 'e1', ts: 1, type: 'todos/insert', payload: { id: 'a', doc: { id: 'a', title: 'v1', done: false } }, parent: 0, branchId: 'main' },
      ],
    });
    const { todos, history } = setup();
    history.import(v1);
    expect(todos.get('a')?.title).toBe('v1');
    expect(history.branches()).toEqual([]);
  });

  it('rejects branches with missing parent without mutating existing state', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'keep', title: 'keep', done: false });

    const bad = JSON.stringify({
      version: 2,
      head: 0,
      events: [],
      branches: [{ id: 'b1', name: 'b1', base: 0, head: 0, parent: 'nonexistent', status: 'open' }],
    });

    expect(() => history.import(bad)).toThrow(/missing parent/);
    expect(todos.get('keep')?.title).toBe('keep');
  });
});

describe('history.version, history.subscribe, branch.subscribe, and merge rules', () => {
  it('increments history.version() and fires history.subscribe() on log, head, and branch changes', () => {
    const { store, todos, history } = setup();
    const v0 = history.version();
    const hListener = vi.fn();
    const sListener = vi.fn();
    history.subscribe(hListener);
    store.subscribe(sListener);

    todos.insert({ id: 'a', title: 'a', done: false });
    expect(history.version()).toBeGreaterThan(v0);
    expect(hListener).toHaveBeenCalledTimes(1);
    expect(sListener).toHaveBeenCalledTimes(1);

    const stateBeforeBranch = store.getState();
    const b = history.branch('feat');
    expect(history.version()).toBeGreaterThan(v0 + 1);
    expect(hListener).toHaveBeenCalledTimes(2);
    // store.subscribe does NOT fire on branch creation and getState() keeps identity
    expect(sListener).toHaveBeenCalledTimes(1);
    expect(store.getState()).toBe(stateBeforeBranch);

    const bListener = vi.fn();
    b.subscribe(bListener);
    b.collection<Todo>('todos').update('a', { title: 'b' });
    expect(hListener).toHaveBeenCalledTimes(3);
    expect(bListener).toHaveBeenCalledTimes(1);
    expect(sListener).toHaveBeenCalledTimes(1);

    b.discard();
    expect(hListener).toHaveBeenCalledTimes(4);
    expect(bListener).toHaveBeenCalledTimes(2);
    expect(sListener).toHaveBeenCalledTimes(1);
  });

  it('updates branch status BEFORE notifying listeners on merge and discard (single notification per channel)', () => {
    const { store, todos, history } = setup();
    todos.insert({ id: 'a', title: 'init', done: false });

    const b = history.branch('feat');
    b.collection<Todo>('todos').update('a', { title: 'updated' });

    const seenInStore: string[] = [];
    const seenInHistory: string[] = [];
    const seenInBranch: string[] = [];

    store.subscribe(() => {
      seenInStore.push(history.branches().find((x) => x.id === b.id)!.status);
    });
    history.subscribe(() => {
      seenInHistory.push(history.branches().find((x) => x.id === b.id)!.status);
    });
    b.subscribe(() => {
      seenInBranch.push(b.status());
    });

    b.merge();
    expect(seenInStore).toEqual(['merged']);
    expect(seenInHistory).toEqual(['merged']);
    expect(seenInBranch).toEqual(['merged']);

    // Discard with child branch: single notification per channel, statuses already updated
    const p = history.branch('p');
    const c = p.branch('c');
    const pHist: string[] = [];
    const pSeen: string[] = [];
    const cSeen: string[] = [];
    history.subscribe(() => {
      const pStatus = history.branches().find((x) => x.id === p.id)!.status;
      const cStatus = history.branches().find((x) => x.id === c.id)!.status;
      pHist.push(`${pStatus},${cStatus}`);
    });
    p.subscribe(() => pSeen.push(p.status()));
    c.subscribe(() => cSeen.push(c.status()));

    p.discard();
    expect(pHist).toEqual(['discarded,discarded']);
    expect(pSeen).toEqual(['discarded']);
    expect(cSeen).toEqual(['discarded']);
  });

  it('registers merge rules if collection was first accessed without options, and throws on conflicting rules', () => {
    const s1 = setup();
    s1.store.collection<Todo>('items'); // first without options
    s1.store.collection<Todo>('items', { merge: { done: 'or' } }); // then with rules

    s1.store.collection<Todo>('items').insert({ id: '1', title: 't', done: false });
    const b = s1.history.branch('b');
    b.collection<Todo>('items').update('1', { done: true });
    s1.store.collection<Todo>('items').update('1', { done: false });

    const res = b.merge();
    expect(s1.store.collection<Todo>('items').get('1')?.done).toBe(true);
    expect(res.conflicts[0]?.resolution).toBe('or');

    // Same rules again -> OK
    expect(() => s1.store.collection<Todo>('items', { merge: { done: 'or' } })).not.toThrow();

    // Conflicting rules -> throws
    expect(() =>
      s1.store.collection<Todo>('items', { merge: { done: 'last-write-wins' } }),
    ).toThrow(/conflicting merge rules/i);
  });

  it('isolates throwing listeners in history.subscribe and branch.subscribe', () => {
    const onListenerError = vi.fn();
    const { history } = setup({ onListenerError });

    const goodHistory = vi.fn();
    history.subscribe(() => {
      throw new Error('history-boom');
    });
    history.subscribe(goodHistory);

    const b = history.branch('feat');
    expect(goodHistory).toHaveBeenCalledTimes(1);

    const goodBranch = vi.fn();
    b.subscribe(() => {
      throw new Error('branch-boom');
    });
    b.subscribe(goodBranch);

    b.discard();
    expect(b.status()).toBe('discarded');
    expect(goodBranch).toHaveBeenCalledTimes(1);
    expect(goodHistory).toHaveBeenCalledTimes(2);
    expect(onListenerError).toHaveBeenCalledTimes(3);
  });

  it('treats identical values (including arrays/objects) on both sides as non-conflicting except for sum', () => {
    type Rich = { id: string; tags: string[]; meta: { a: number }; count: number };
    let idSeq = 0;
    let clock = 0;
    const store = createStore({
      genId: () => `id${++idSeq}`,
      now: () => ++clock,
      onConflict: 'error',
    });
    const col = store.collection<Rich>('rich', { merge: { count: 'sum' } });
    col.insert({ id: '1', tags: ['x'], meta: { a: 1 }, count: 0 });

    const b = store.history.branch('b');
    const bcol = b.collection<Rich>('rich');
    // Both sides write equal array/object values -> NOT a conflict even with onConflict: 'error'
    col.update('1', { tags: ['a', 'b'], meta: { a: 2 }, count: 1 });
    bcol.update('1', { tags: ['a', 'b'], meta: { a: 2 }, count: 1 });

    const res = b.merge();
    expect(res.conflicts).toEqual([
      { collection: 'rich', id: '1', field: 'count', kind: 'field', resolution: 'sum' },
    ]);
    expect(res.applied).toBe(1);
    expect(col.get('1')).toEqual({ id: '1', tags: ['a', 'b'], meta: { a: 2 }, count: 2 });
  });

  it('throws MergeConflictError on update-vs-remove and remove-vs-update when onConflict is error', () => {
    // 1. update-vs-remove
    const s1 = setup({ onConflict: 'error' });
    s1.todos.insert({ id: 'a', title: 'base', done: false });
    const b1 = s1.history.branch('b1');
    s1.todos.remove('a');
    b1.collection<Todo>('todos').update('a', { title: 'revive' });

    const head1 = s1.history.head();
    expect(() => b1.merge()).toThrow(MergeConflictError);
    expect(s1.history.head()).toBe(head1);
    expect(s1.todos.get('a')).toBeUndefined();
    expect(b1.status()).toBe('open');

    // 2. remove-vs-update
    const s2 = setup({ onConflict: 'error' });
    s2.todos.insert({ id: 'a', title: 'base', done: false });
    const b2 = s2.history.branch('b2');
    s2.todos.update('a', { title: 'keep' });
    b2.collection<Todo>('todos').remove('a');

    const head2 = s2.history.head();
    let err2: unknown;
    try {
      b2.merge();
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(MergeConflictError);
    expect((err2 as MergeConflictError).conflicts).toEqual([
      { collection: 'todos', id: 'a', field: null, kind: 'remove-vs-update', resolution: 'unresolved' },
    ]);
    expect(s2.history.head()).toBe(head2);
    expect(s2.todos.get('a')?.title).toBe('keep');
    expect(b2.status()).toBe('open');
  });

  it('rejects self-referential and cyclic branch parents in importLog without mutating state', () => {
    const { todos, history } = setup();
    todos.insert({ id: 'keep', title: 'keep', done: false });

    const selfRef = JSON.stringify({
      version: 2,
      head: 0,
      events: [],
      branches: [{ id: 'b1', name: 'b1', base: 0, head: 0, parent: 'b1', status: 'open' }],
    });
    expect(() => history.import(selfRef)).toThrow(/parent/);
    expect(todos.get('keep')?.title).toBe('keep');

    const cycle = JSON.stringify({
      version: 2,
      head: 0,
      events: [],
      branches: [
        { id: 'b1', name: 'b1', base: 0, head: 0, parent: 'b2', status: 'open' },
        { id: 'b2', name: 'b2', base: 0, head: 0, parent: 'b1', status: 'open' },
      ],
    });
    expect(() => history.import(cycle)).toThrow(/parent/);
    expect(todos.get('keep')?.title).toBe('keep');
  });
});
