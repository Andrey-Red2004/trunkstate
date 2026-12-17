# trunkstate

State as a **branching event log**. Undo/redo, time travel and (soon) optimistic
rollback and offline sync come from the data model instead of add-on libraries.

> Status: **phase (a)** — log + derived state + undo/redo/time travel. Named
> branches & merge (b), React binding (c), persistence & sync (d) and the demo (e) come next.

## Quick look

```ts
import { createStore } from 'trunkstate';

const store = createStore();
const todos = store.collection<{ id: string; title: string; done: boolean }>('todos', {
  merge: { title: 'last-write-wins', done: 'or' }, // stored now, enforced in phase (b)
});

const addTwo = store.action('addTwo', () => {      // one undo step
  todos.insert({ title: 'a', done: false });
  todos.insert({ title: 'b', done: false });
});

addTwo();
store.history.undo();                 // both gone
store.history.redo();                 // both back
store.history.stateAt(1);             // read-only time travel
store.history.export();               // JSON to reproduce a bug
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

## Known limits (phase a)

- `batch` does not roll back if the function throws (branches will solve this in b).
- `merge` rules are declared but not used yet.
- The head is local state; it travels in `export()` but is not a log event.

## Develop

    npm install && npm test && npm run typecheck
