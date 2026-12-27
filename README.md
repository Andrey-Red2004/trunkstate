# trunkstate

State as a **branching event log**. Undo/redo, time travel, named branches with
three-way field-level merge, and React bindings come from the data model instead
of add-on libraries.

> Status: **phase (d3)** — core log + branches & merge + persistence + optimistic
> updates + offline sync (`trunkstate`), and React bindings (`trunkstate-react`).
> The demo app (e) comes next.

## Quick look

```ts
import { createStore } from 'trunkstate';

const store = createStore();
const todos = store.collection<{ id: string; title: string; done: boolean }>('todos', {
  merge: { title: 'last-write-wins', done: 'or' },
});

const addTwo = store.action('addTwo', () => {      // one undo step
  todos.insert({ title: 'a', done: false });
  todos.insert({ title: 'b', done: false });
});

addTwo();
store.history.undo();                 // both gone
store.history.redo();                 // both back
store.history.stateAt(1);             // read-only time travel
store.history.export();               // JSON (version 2) to reproduce a bug
```

## Model

- The log is a **tree**: every event has a `parent`. It is append-only and frozen.
- `head` is a cursor. `undo`/`redo`/`checkout` only move it; nothing is deleted.
- Undo followed by a new action forks the tree. The abandoned future stays
  reachable via `history.tips()` + `history.checkout(seq)`.
- State at an event = reduce of the unique path ROOT → event. Snapshots every N
  events (default 100) are valid for every lineage, so they are shared.
- `store.batch` / `store.action` group events (`tx`) into a single undo step
  and a single notification.

## Branches and merge

A branch is a **named lane** in the same global event tree (`branchId`), not a
copied store. Reads and writes on a branch are isolated from `main` and from
other branches until merged or discarded.

```ts
const draft = store.history.branch('edit-todo');
const dtodos = draft.collection<Todo>('todos'); // inherits merge rules from store
dtodos.update('a', { title: 'Updated in draft' }); // main does not see this

const { applied, conflicts } = draft.merge(); // single undoable step on main
// or: draft.discard(); // marks discarded; events stay in the append-only log
```

- **Nested branches**: `draft.branch('sub')` creates a child branch that merges into `draft` (and `draft` into `main`). Discarding a parent branch discards its open children.
- **Lifecycle**: branches are `open`, `merged`, or `discarded`. Writing, branching, or merging a non-open branch throws. Branches do not have their own `undo`/`redo`.
- **Three-way field-level merge (`planMerge`)**: computes LCA using event depths and replays branch events (`LCA → head`) over the target state.
  - Field touched only by the branch: applied if different from target.
  - Field touched by both with equal values (deep equality for arrays/objects): not a conflict (except `'sum'`, which always adds deltas).
  - Field touched by both with different values: resolved via collection `merge` rules (`'last-write-wins'`, `'or'`, `'sum'` via deltas) or `onConflict` (`'last-write-wins'` default, or `'error'`, which throws `MergeConflictError` atomically without mutating target).
  - Whole-document conflicts (`update-vs-remove`, `remove-vs-update`): under `'error'`, throws `MergeConflictError` atomically; under `'last-write-wins'`, most recent `(ts, seq)` wins (a winning update after a remove re-inserts the document).
- **Notifications**: `store.subscribe` fires only on `main` changes; `history.subscribe` fires on any `history.version()` increment (log, head, or branch lifecycle); `branch.subscribe` fires on that branch's state or status changes.

## React (`trunkstate-react`)

```tsx
import { TrunkProvider, useCollection, useHistory, useBranch } from 'trunkstate-react';

function App() {
  return (
    <TrunkProvider store={store}>
      <TodoList />
    </TrunkProvider>
  );
}
```

- `useStore()`: returns the `Store` from `<TrunkProvider>` (throws if missing).
- `useCollection<T>(name)`: subscribes via `useSyncExternalStore` to `store.getState()[name]`. Components only re-render when their own collection changes; `items` keeps referential identity until changed.
- `useHistory()`: subscribes to `history.subscribe` keyed by `history.version()`. Exposes `{ undo, redo, canUndo, canRedo, head, tips, branches, checkout, stateAt }` with stable action identities.
- `useBranch()`: manages an optional draft branch (`begin(name?)`, `merge(opts?)`, `discard()`, `branch`, `status`, `collection(name)`). Subscribes via `branch.subscribe`, automatically discards open branches on unmount, and is compatible with `React.StrictMode` and SSR.
- `usePending()`: subscribes to `store.pending()` via `useSyncExternalStore` to show in-flight optimistic actions.

## Optimistic updates

```ts
await store.optimistic(
  (tx) => tx.collection<Todo>('todos').update(id, { done: true }), // instant in getState()
  () => api.save(id), // confirms into main as 1 undo step, or rolls back on reject
);
```

- Pending changes sit as an overlay on top of confirmed state (`store.getState()` = `store.getConfirmedState()` + `store.pending()`), keeping the event log clean until confirmed.
- Confirmations are committed to `main` in emission order (each in a single `tx`), while rejections roll back immediately without undoing other actions.
- `history`, `undo`/`redo`, `branches`, `export()`, and `persist()` operate only on confirmed state; pending actions are discarded on `import()` and do not survive a page reload.

## Persistence

```ts
import { createStore, persist, indexedDBAdapter } from 'trunkstate';

const store = createStore();
const todos = store.collection<Todo>('todos', { merge: { done: 'or' } });

const persistence = persist(store, {
  adapter: indexedDBAdapter({ dbName: 'my-app', key: 'main' }),
  debounceMs: 250,
  onError: (err) => console.error(err),
});

await persistence.ready; // wait before rendering so restored state is ready
createRoot(rootEl).render(
  <TrunkProvider store={store}>
    <App />
  </TrunkProvider>,
);
```

- `StorageAdapter`: `{ load(), save(record, expectedRev), clear() }` with built-in `indexedDBAdapter` and `memoryAdapter` (useful for tests and SSR).
- `persistence.ready`: resolves once the stored log is loaded and imported (rejects if the store changed before loading finished, if the store already had data while storage was non-empty, or if stored data is corrupt).
- `persistence.flush()`: waits for `ready` and any in-flight save, and writes pending changes immediately.
- `persistence.clear()`: cancels pending debounces, waits for any in-flight save, and clears storage (works even if `ready` rejected).
- `persistence.stop()`: stops saving and removes lifecycle listeners.
- **Multi-tab safety**: each save writes a random revision token checked inside the same IndexedDB `readwrite` transaction (`RevisionConflictError` stops saving and notifies `onError` instead of overwriting another tab's data).

## Offline sync

```ts
import { createStore, createSync, memoryServer } from 'trunkstate';

const server = memoryServer();
const store = createStore();
const sync = createSync(store, {
  transport: server.transport(),
  clientId: 'tab-1',
  onError: (err) => console.error(err),
});

await sync.now(); // pushes confirmed main outbox, then pulls remote entries
sync.status();    // { pending, cursor, lastError }
sync.stop();
```

- **Server-ordered & idempotent**: the server assigns monotonic `serverVersion`s and deduplicates by `mutationId` (`store.newId()`).
- **Confirmed `main` only**: writes, `undo`/`redo`, `checkout`, branch merges, and confirmed optimistic actions are diffed at field level into `outbox`. Open branches and pending optimistic actions are not synced.
- **Conflict rules**: last-arrival-wins by default; `'sum'` fields send deltas; `'or'` fields combine with `Boolean(serverVal) || Boolean(incomingVal)` only when *another* `clientId` modified that field after `baseVersion`; updates on deleted docs and duplicate inserts are ignored and reported via `onError`; `undo`/`redo`/`checkout` carry expected values and are ignored if stale.
- **Remote undo barrier**: pulling changes from other clients advances `remoteBarrierSeq`, preventing `undo()` and `checkout()` from crossing remote changes (`stateAt()` remains unrestricted).
- **Persisted outbox**: `outbox`, `cursor`, `serverState`, and `remoteBarrierSeq` are saved atomically inside `export()` / `persist()`.

## Known limits

- `batch` does not roll back if the callback throws (use branches for isolated, discardable edits).
- **Persistence**: saves the full `history.export()` payload, so serialization cost grows with log size; there is no log compaction yet; branches that were `open` when the page closed remain `open` after restore; `flush()` on `pagehide` / `visibilitychange` is **best effort** (the last few milliseconds of changes may be lost on abrupt unload).
- **Two tabs & `clear()`**: if two tabs share the same IndexedDB and one stops persisting due to `RevisionConflictError`, its unsent local changes are **lost** when that tab closes. Calling `persistence.clear()` also deletes the locally stored `outbox` and `cursor`, so unsent mutations are lost on reload after `clear()`.
- **Offline sync**: no automatic background retries, WebSockets, or cross-tab broadcast channel; the demo app (e) is not implemented yet.

## Develop

    npm install && npm test && npm run typecheck
