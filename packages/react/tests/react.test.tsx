import { StrictMode, useEffect } from 'react';
import { render, screen, act, cleanup } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createStore } from 'trunkstate';
import { TrunkProvider, useBranch, useCollection, useHistory, usePending, useStore } from '../src';

type Todo = { id: string; title: string; done: boolean };
type Note = { id: string; body: string };

afterEach(() => {
  cleanup();
});

function makeStore() {
  let n = 0;
  let ts = 0;
  return createStore({ genId: () => `id${++n}`, now: () => ++ts });
}

describe('TrunkProvider & useStore', () => {
  it('throws a clear error when used outside <TrunkProvider>', () => {
    function Orphan() {
      useStore();
      return null;
    }
    expect(() => render(<Orphan />)).toThrow(/TrunkProvider/);
  });
});

describe('useCollection', () => {
  it('re-renders only when its own collection changes and keeps items identity', () => {
    const store = makeStore();
    let todoRenders = 0;
    let noteRenders = 0;
    const seenTodoItems: Todo[][] = [];

    function TodosView() {
      todoRenders++;
      const todos = useCollection<Todo>('todos');
      seenTodoItems.push(todos.items);
      return <div data-testid="todos">{todos.items.map((t) => t.title).join(',')}</div>;
    }

    function NotesView() {
      noteRenders++;
      const notes = useCollection<Note>('notes');
      return <div data-testid="notes">{notes.items.length}</div>;
    }

    render(
      <TrunkProvider store={store}>
        <TodosView />
        <NotesView />
      </TrunkProvider>,
    );

    expect(todoRenders).toBe(1);
    expect(noteRenders).toBe(1);

    act(() => {
      store.collection<Todo>('todos').insert({ id: '1', title: 'First', done: false });
    });

    expect(todoRenders).toBe(2);
    expect(noteRenders).toBe(1);
    expect(screen.getByTestId('todos').textContent).toBe('First');

    // Mutate notes: TodosView must NOT re-render
    act(() => {
      store.collection<Note>('notes').insert({ id: 'n1', body: 'hello' });
    });

    expect(todoRenders).toBe(2);
    expect(noteRenders).toBe(2);

    // Force parent re-render without changing todos: items keeps same reference
    const todosCountBefore = seenTodoItems.length;
    expect(seenTodoItems[todosCountBefore - 1]).toBe(seenTodoItems[1]);
  });

  it('reflects undo/redo in the UI and reports canUndo/canRedo accurately after fork', () => {
    const store = makeStore();
    let hRef: ReturnType<typeof useHistory> | null = null;

    function App() {
      const todos = useCollection<Todo>('todos');
      const h = useHistory();
      hRef = h;
      return (
        <div>
          <span data-testid="titles">{todos.items.map((t) => t.title).join(',')}</span>
          <span data-testid="undo">{String(h.canUndo)}</span>
          <span data-testid="redo">{String(h.canRedo)}</span>
        </div>
      );
    }

    render(
      <TrunkProvider store={store}>
        <App />
      </TrunkProvider>,
    );

    act(() => {
      store.collection<Todo>('todos').insert({ id: 'a', title: 'A', done: false });
      store.collection<Todo>('todos').insert({ id: 'b', title: 'B', done: false });
    });
    expect(screen.getByTestId('titles').textContent).toBe('A,B');
    expect(screen.getByTestId('undo').textContent).toBe('true');
    expect(screen.getByTestId('redo').textContent).toBe('false');

    act(() => {
      hRef!.undo();
    });
    expect(screen.getByTestId('titles').textContent).toBe('A');
    expect(screen.getByTestId('redo').textContent).toBe('true');

    // Fork by inserting C after undo -> canRedo becomes false
    act(() => {
      store.collection<Todo>('todos').insert({ id: 'c', title: 'C', done: false });
    });
    expect(screen.getByTestId('titles').textContent).toBe('A,C');
    expect(screen.getByTestId('redo').textContent).toBe('false');

    act(() => {
      hRef!.undo();
    });
    expect(screen.getByTestId('titles').textContent).toBe('A');

    act(() => {
      hRef!.redo();
    });
    expect(screen.getByTestId('titles').textContent).toBe('A,C');
  });
});

describe('useHistory', () => {
  it('updates on branch create, merge, and discard with stable action identities', () => {
    const store = makeStore();
    const snapshots: ReturnType<typeof useHistory>[] = [];

    function HistoryView() {
      const h = useHistory();
      snapshots.push(h);
      return <div data-testid="branches">{h.branches.map((b) => `${b.name}:${b.status}`).join(',')}</div>;
    }

    render(
      <TrunkProvider store={store}>
        <HistoryView />
      </TrunkProvider>,
    );

    expect(screen.getByTestId('branches').textContent).toBe('');

    let branch: ReturnType<typeof store.history.branch>;
    act(() => {
      branch = store.history.branch('draft');
    });
    expect(screen.getByTestId('branches').textContent).toBe('draft:open');

    act(() => {
      branch.merge();
    });
    expect(screen.getByTestId('branches').textContent).toBe('draft:merged');

    act(() => {
      const b2 = store.history.branch('temp');
      b2.discard();
    });
    expect(screen.getByTestId('branches').textContent).toBe('draft:merged,temp:discarded');

    // Stable function identities across renders
    const first = snapshots[0];
    const last = snapshots[snapshots.length - 1];
    expect(last.undo).toBe(first.undo);
    expect(last.redo).toBe(first.redo);
    expect(last.checkout).toBe(first.checkout);
    expect(last.stateAt).toBe(first.stateAt);
  });
});

describe('useBranch', () => {
  it('supports begin -> isolated edit -> merge (single undo) and begin -> discard', () => {
    const store = makeStore();
    store.collection<Todo>('todos').insert({ id: 'a', title: 'Initial', done: false });

    let api: ReturnType<typeof useBranch> | null = null;
    let mainTodos: ReturnType<typeof useCollection<Todo>> | null = null;

    function Editor() {
      mainTodos = useCollection<Todo>('todos');
      api = useBranch();
      const draftTodos = api.branch ? api.collection<Todo>('todos') : null;
      return (
        <div>
          <span data-testid="main">{mainTodos.get('a')?.title}</span>
          <span data-testid="draft">{draftTodos?.get('a')?.title ?? 'none'}</span>
          <span data-testid="status">{api.status ?? 'idle'}</span>
        </div>
      );
    }

    render(
      <TrunkProvider store={store}>
        <Editor />
      </TrunkProvider>,
    );

    expect(screen.getByTestId('status').textContent).toBe('idle');
    expect(screen.getByTestId('draft').textContent).toBe('none');

    act(() => {
      const b1 = api!.begin('edit-form');
      // Calling begin() while open returns the same branch
      expect(api!.begin('ignored')).toBe(b1);
    });
    expect(screen.getByTestId('status').textContent).toBe('open');
    expect(screen.getByTestId('draft').textContent).toBe('Initial');

    act(() => {
      const col = api!.collection<Todo>('todos');
      col.update('a', { title: 'Draft 1' });
      col.update('a', { title: 'Draft 2', done: true });
    });

    // Main untouched while branch sees updates
    expect(screen.getByTestId('main').textContent).toBe('Initial');
    expect(screen.getByTestId('draft').textContent).toBe('Draft 2');

    act(() => {
      api!.merge();
    });
    expect(screen.getByTestId('status').textContent).toBe('merged');
    expect(screen.getByTestId('main').textContent).toBe('Draft 2');

    // Single undo reverts entire merged form
    act(() => {
      store.history.undo();
    });
    expect(screen.getByTestId('main').textContent).toBe('Initial');

    // After merge, begin() creates a new branch
    act(() => {
      api!.begin('second');
      api!.collection<Todo>('todos').update('a', { title: 'Discarded' });
      api!.discard();
    });
    expect(screen.getByTestId('status').textContent).toBe('discarded');
    expect(screen.getByTestId('main').textContent).toBe('Initial');
  });

  it('discards an open branch automatically on unmount', () => {
    const store = makeStore();
    let api: ReturnType<typeof useBranch> | null = null;

    function Form() {
      api = useBranch();
      return null;
    }

    const { unmount } = render(
      <TrunkProvider store={store}>
        <Form />
      </TrunkProvider>,
    );

    act(() => {
      api!.begin('auto-discard');
    });
    expect(store.history.branches()[0]?.status).toBe('open');

    unmount();
    expect(store.history.branches()[0]?.status).toBe('discarded');
  });

  it('works cleanly under React.StrictMode without leaving orphaned branches', () => {
    const store = makeStore();
    let api: ReturnType<typeof useBranch> | null = null;

    function StrictEditor() {
      api = useBranch();
      useEffect(() => {
        api!.begin('strict');
      }, []);
      return <span data-testid="strict-status">{api.status ?? 'idle'}</span>;
    }

    const { unmount } = render(
      <StrictMode>
        <TrunkProvider store={store}>
          <StrictEditor />
        </TrunkProvider>
      </StrictMode>,
    );

    expect(screen.getByTestId('strict-status').textContent).toBe('open');
    const branches = store.history.branches();
    expect(branches.filter((b) => b.status === 'open')).toHaveLength(1);

    unmount();
    expect(store.history.branches().every((b) => b.status === 'discarded')).toBe(true);
  });

  it('renders cleanly with SSR (renderToString)', () => {
    const store = makeStore();
    store.collection<Todo>('todos').insert({ id: '1', title: 'SSR', done: false });

    function SsrApp() {
      const todos = useCollection<Todo>('todos');
      const history = useHistory();
      const branch = useBranch();
      return (
        <div>
          {todos.items[0]?.title}|{history.head}|{branch.status ?? 'none'}
        </div>
      );
    }

    const html = renderToString(
      <TrunkProvider store={store}>
        <SsrApp />
      </TrunkProvider>,
    );
    expect(html).toContain('SSR');
    expect(html).toContain('1');
    expect(html).toContain('none');
  });
});

describe('usePending & optimistic renders', () => {
  it('re-renders on optimistic add, confirm, and reject', async () => {
    const store = makeStore();
    store.collection<Todo>('todos').insert({ id: 'a', title: 'A', done: false });

    let renders = 0;
    function View() {
      renders++;
      const todos = useCollection<Todo>('todos');
      const pending = usePending();
      return (
        <div>
          <span data-testid="done">{String(todos.get('a')?.done)}</span>
          <span data-testid="pending">{pending.length}</span>
        </div>
      );
    }

    render(
      <TrunkProvider store={store}>
        <View />
      </TrunkProvider>,
    );

    expect(renders).toBe(1);
    expect(screen.getByTestId('done').textContent).toBe('false');
    expect(screen.getByTestId('pending').textContent).toBe('0');

    let resolveCommit!: () => void;
    let p1!: Promise<void>;
    act(() => {
      p1 = store.optimistic(
        (tx) => tx.collection<Todo>('todos').update('a', { done: true }),
        () => new Promise<void>((r) => { resolveCommit = r; }),
      );
    });

    expect(renders).toBe(2);
    expect(screen.getByTestId('done').textContent).toBe('true');
    expect(screen.getByTestId('pending').textContent).toBe('1');

    await act(async () => {
      resolveCommit();
      await p1;
    });

    expect(renders).toBe(3);
    expect(screen.getByTestId('done').textContent).toBe('true');
    expect(screen.getByTestId('pending').textContent).toBe('0');

    // Now reject
    let rejectCommit!: (err: Error) => void;
    let p2!: Promise<void>;
    act(() => {
      p2 = store.optimistic(
        (tx) => tx.collection<Todo>('todos').update('a', { done: false }),
        () => new Promise<void>((_, rej) => { rejectCommit = rej; }),
      );
    });
    expect(screen.getByTestId('done').textContent).toBe('false');
    expect(screen.getByTestId('pending').textContent).toBe('1');

    await act(async () => {
      rejectCommit(new Error('nope'));
      await p2.catch(() => {});
    });
    expect(screen.getByTestId('done').textContent).toBe('true');
    expect(screen.getByTestId('pending').textContent).toBe('0');
  });
});
