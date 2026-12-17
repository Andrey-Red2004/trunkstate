import { createCollection, type Collection } from './collection';
import { EMPTY_STATE, applyEvent } from './reducer';
import {
  ROOT,
  type CollectionOptions,
  type History,
  type Seq,
  type State,
  type StoreOptions,
  type TipInfo,
  type TrunkEvent,
} from './types';

const defaultGenId = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * The store keeps an append-only event tree. History operations move the
 * current head through it, leaving every previously recorded path available.
 */
export class Store {
  private readonly events: TrunkEvent[] = [];
  private depth: number[] = [0];
  private children = new Map<Seq, Seq[]>();
  private preferred = new Map<Seq, Seq>();
  private snapshots = new Map<Seq, State>();
  private readonly listeners = new Set<() => void>();

  private readonly snapshotEvery: number;
  private readonly now: () => number;
  private readonly genId: () => string;

  private head: Seq = ROOT;
  private current: State = EMPTY_STATE;

  private tx: string | null = null;
  private txNesting = 0;
  private pending = false;

  readonly history: History;
  private readonly collections = new Map<string, Collection<any>>();

  constructor(opts: StoreOptions = {}) {
    this.snapshotEvery = Math.max(1, opts.snapshotEvery ?? 100);
    this.now = opts.now ?? Date.now;
    this.genId = opts.genId ?? defaultGenId;

    this.history = {
      undo: () => this.undo(),
      redo: () => this.redo(),
      canUndo: () => this.head !== ROOT,
      canRedo: () => this.nextOf(this.head) !== undefined,
      head: () => this.head,
      checkout: (seq) => {
        this.assertSeq(seq);
        this.moveTo(seq);
      },
      stateAt: (seq) => {
        this.assertSeq(seq);
        return this.stateAt(seq);
      },
      log: () => this.events.slice(),
      tips: () => this.tips(),
      export: () => JSON.stringify({ version: 1, head: this.head, events: this.events }),
      import: (json) => this.importLog(json),
      stats: () => ({ events: this.events.length, snapshots: this.snapshots.size }),
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getState = (): State => this.current;

  newId = (): string => this.genId();

  collection = <T extends { id: string }>(name: string, options?: CollectionOptions): Collection<T> => {
    let c = this.collections.get(name);
    if (!c) {
      c = createCollection<T>(this, name, options);
      this.collections.set(name, c);
    }
    return c as Collection<T>;
  };

  /**
   * Groups changes into one undo step and notification. If the callback
   * throws, any events already recorded remain in the log.
   */
  batch = <R>(fn: () => R): R => {
    const outer = this.txNesting === 0;
    if (outer) this.tx = this.genId();
    this.txNesting++;
    try {
      return fn();
    } finally {
      this.txNesting--;
      if (outer) {
        this.tx = null;
        if (this.pending) this.emit();
      }
    }
  };

  action = <A extends unknown[], R>(name: string, fn: (...args: A) => R): ((...args: A) => R) => {
    const wrapped = (...args: A): R => this.batch(() => fn(...args));
    Object.defineProperty(wrapped, 'name', { value: name });
    return wrapped;
  };

  dispatch = (type: string, payload: unknown): TrunkEvent => {
    const seq = this.events.length + 1;
    const event: TrunkEvent = Object.freeze({
      seq,
      id: this.genId(),
      ts: this.now(),
      type,
      payload,
      parent: this.head,
      branchId: 'main',
      ...(this.tx ? { tx: this.tx } : {}),
    });

    this.events.push(event);
    this.depth[seq] = this.depth[event.parent] + 1;
    const siblings = this.children.get(event.parent);
    if (siblings) siblings.push(seq);
    else this.children.set(event.parent, [seq]);
    this.preferred.set(event.parent, seq);

    const next = applyEvent(this.current, event);
    this.maybeSnapshot(seq, next);
    this.head = seq;
    this.current = next;
    this.notify();
    return event;
  };

  private event(seq: Seq): TrunkEvent {
    return this.events[seq - 1];
  }

  private nextOf(seq: Seq): Seq | undefined {
    return this.preferred.get(seq) ?? this.children.get(seq)?.at(-1);
  }

  private assertSeq(seq: Seq): void {
    if (!Number.isInteger(seq) || seq < 0 || seq > this.events.length) {
      throw new RangeError(`trunkstate: seq ${seq} is out of range (0..${this.events.length})`);
    }
  }

  private maybeSnapshot(seq: Seq, state: State): void {
    if (this.depth[seq] % this.snapshotEvery === 0) this.snapshots.set(seq, state);
  }

  private stateAt(seq: Seq): State {
    const path: TrunkEvent[] = [];
    let cur = seq;
    let state: State = EMPTY_STATE;
    while (cur !== ROOT) {
      const snap = this.snapshots.get(cur);
      if (snap) {
        state = snap;
        break;
      }
      const e = this.event(cur);
      path.push(e);
      cur = e.parent;
    }
    for (let i = path.length - 1; i >= 0; i--) {
      state = applyEvent(state, path[i]);
      this.maybeSnapshot(path[i].seq, state);
    }
    return state;
  }

  private moveTo(seq: Seq): void {
    if (seq === this.head) return;
    this.head = seq;
    this.current = this.stateAt(seq);
    this.notify();
  }

  private undo(): boolean {
    if (this.head === ROOT) return false;
    const tx = this.event(this.head).tx;
    let node = this.head;
    do {
      const e = this.event(node);
      this.preferred.set(e.parent, node);
      node = e.parent;
    } while (tx !== undefined && node !== ROOT && this.event(node).tx === tx);
    this.moveTo(node);
    return true;
  }

  private redo(): boolean {
    let node = this.nextOf(this.head);
    if (node === undefined) return false;
    const tx = this.event(node).tx;
    while (tx !== undefined) {
      const n = this.nextOf(node);
      if (n === undefined || this.event(n).tx !== tx) break;
      node = n;
    }
    this.moveTo(node);
    return true;
  }

  private tips(): TipInfo[] {
    if (this.events.length === 0) return [{ seq: ROOT, depth: 0 }];
    return this.events
      .filter((e) => !this.children.has(e.seq))
      .map((e) => ({ seq: e.seq, depth: this.depth[e.seq] }));
  }

  private importLog(json: string): void {
    const data = JSON.parse(json) as { version?: number; head?: Seq; events?: TrunkEvent[] };
    if (data.version !== 1 || !Array.isArray(data.events) || typeof data.head !== 'number') {
      throw new Error('trunkstate: unsupported or malformed log');
    }
    const events = data.events;
    events.forEach((e, i) => {
      if (e.seq !== i + 1 || !Number.isInteger(e.parent) || e.parent < 0 || e.parent >= e.seq) {
        throw new Error(`trunkstate: malformed log at event #${i + 1}`);
      }
    });
    if (!Number.isInteger(data.head) || data.head < 0 || data.head > events.length) {
      throw new Error('trunkstate: head is out of range');
    }

    this.events.length = 0;
    this.depth = [0];
    this.children = new Map();
    this.preferred = new Map();
    this.snapshots = new Map();
    for (const raw of events) {
      const e = Object.freeze({ ...raw });
      this.events.push(e);
      this.depth[e.seq] = this.depth[e.parent] + 1;
      const sib = this.children.get(e.parent);
      if (sib) sib.push(e.seq);
      else this.children.set(e.parent, [e.seq]);
    }
    this.head = data.head;
    this.current = this.stateAt(this.head);
    this.notify();
  }

  private notify(): void {
    if (this.txNesting > 0) this.pending = true;
    else this.emit();
  }

  private emit(): void {
    this.pending = false;
    for (const l of [...this.listeners]) l();
  }
}

export function createStore(opts?: StoreOptions): Store {
  return new Store(opts);
}
