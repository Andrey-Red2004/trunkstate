import { Branch, type BranchStoreBridge } from './branch';
import { createCollection, type Collection } from './collection';
import { planMerge } from './merge';
import { EMPTY_STATE, applyEvent, splitType } from './reducer';
import {
  ROOT,
  type BranchInfo,
  type CollectionHost,
  type CollectionOptions,
  type History,
  type MergeOptions,
  type MergeResult,
  type MergeRule,
  type OnConflict,
  type OptimisticOp,
  type OptimisticTx,
  type PendingAction,
  type Seq,
  type State,
  type StoreOptions,
  type SyncMutation,
  type SyncStateSnapshot,
  type TipInfo,
  type TrunkEvent,
} from './types';

const defaultGenId = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const EMPTY_PENDING: readonly PendingAction[] = Object.freeze([]);

function sameRules(a: Record<string, MergeRule>, b: Record<string, MergeRule>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a[k] === b[k]);
}

interface PendingEntry {
  readonly id: string;
  readonly ops: readonly OptimisticOp[];
  readonly epoch: number;
  status: 'pending' | 'fulfilled';
  result?: unknown;
  resolve: (value: any) => void;
  reject: (reason?: unknown) => void;
}

/**
 * The store keeps an append-only event tree. History operations move the
 * current head through it, leaving every previously recorded path available.
 */
export class Store implements CollectionHost {
  private readonly events: TrunkEvent[] = [];
  private depth: number[] = [0];
  private children = new Map<Seq, Seq[]>();
  private preferred = new Map<Seq, Seq>();
  private snapshots = new Map<Seq, State>();
  private readonly listeners = new Set<() => void>();
  private readonly historyListeners = new Set<() => void>();
  private readonly mainConfirmedListeners = new Set<
    (kind: 'write' | 'undo' | 'redo' | 'checkout' | 'import' | 'sync') => void
  >();

  private readonly snapshotEvery: number;
  private readonly now: () => number;
  private readonly genId: () => string;
  private readonly defaultOnConflict: OnConflict;
  private readonly onListenerError?: (error: unknown) => void;

  private head: Seq = ROOT;
  private current: State = EMPTY_STATE;
  private effectiveState: State = EMPTY_STATE;
  private _version = 0;
  private remoteBarrierSeq: Seq = ROOT;
  private syncStateData: {
    cursor: number;
    outbox: readonly SyncMutation[];
    serverState: State;
  } = { cursor: 0, outbox: [], serverState: EMPTY_STATE };
  private currentTransitionKind: 'write' | 'undo' | 'redo' | 'checkout' | 'import' | 'sync' = 'write';
  private mainConfirmedPending = false;

  private readonly pendingQueue: PendingEntry[] = [];
  private pendingSnapshot: readonly PendingAction[] = EMPTY_PENDING;
  private importEpoch = 0;
  private inOptimisticMutate = false;

  private tx: string | null = null;
  private txNesting = 0;
  private pendingNotification = false;
  private historyPending = false;

  readonly history: History;
  private readonly collections = new Map<string, Collection<any>>();
  private readonly collectionRules = new Map<string, Record<string, MergeRule>>();
  private readonly branchList: Branch[] = [];
  private readonly branchMap = new Map<string, Branch>();
  private readonly bridge: BranchStoreBridge;

  constructor(opts: StoreOptions = {}) {
    this.snapshotEvery = Math.max(1, opts.snapshotEvery ?? 100);
    this.now = opts.now ?? Date.now;
    this.genId = opts.genId ?? defaultGenId;
    this.defaultOnConflict = opts.onConflict ?? 'last-write-wins';
    this.onListenerError = opts.onListenerError;

    this.bridge = {
      append: (type, payload, parent, branchId, parentState, tx) =>
        this.append(type, payload, parent, branchId, parentState, tx),
      newId: () => this.newId(),
      notifyHistory: () => this.notifyHistory(),
      onListenerError: (err) => this.handleListenerError(err),
      assertCanWriteBranch: (type, payload) => {
        if (this.inOptimisticMutate) {
          throw new Error('trunkstate: cannot write to a branch inside optimistic mutate; use tx instead');
        }
        this.assertNotPendingOnly(type, payload);
      },
      createBranch: (parentId, base, baseState, name) =>
        this.createBranch(parentId, base, baseState, name),
      mergeBranch: (branch, mergeOpts) => this.mergeBranch(branch, mergeOpts),
      discardBranch: (branch) => this.discardBranch(branch),
    };

    this.history = {
      undo: () => this.undo(),
      redo: () => this.redo(),
      canUndo: () => this.canUndo(),
      canRedo: () => this.nextOf(this.head) !== undefined,
      head: () => this.head,
      checkout: (seq) => {
        this.assertSeq(seq);
        if (this.remoteBarrierSeq !== ROOT && !this.isDescendantOf(seq, this.remoteBarrierSeq)) {
          throw new Error('trunkstate: cannot checkout past remote sync barrier');
        }
        this.moveTo(seq, 'checkout');
      },
      stateAt: (seq) => {
        this.assertSeq(seq);
        return this.stateAt(seq);
      },
      log: () => this.events.slice(),
      tips: () => this.tips(),
      version: () => this._version,
      subscribe: (listener) => {
        this.historyListeners.add(listener);
        return () => {
          this.historyListeners.delete(listener);
        };
      },
      branch: (name) => this.createBranch('main', this.head, this.current, name),
      branches: () => this.branchList.map((b) => b.info()),
      getBranch: (id) => this.branchMap.get(id),
      export: () => {
        const hasSync =
          this.syncStateData.cursor > 0 ||
          this.syncStateData.outbox.length > 0 ||
          this.remoteBarrierSeq > 0;
        return JSON.stringify({
          version: 2,
          head: this.head,
          events: this.events,
          branches: this.branchList.map((b) => b.info()),
          ...(this.preferred.size > 0 ? { preferred: [...this.preferred.entries()] } : {}),
          ...(hasSync
            ? {
                syncState: {
                  cursor: this.syncStateData.cursor,
                  outbox: this.syncStateData.outbox,
                  serverState: this.syncStateData.serverState,
                  remoteBarrierSeq: this.remoteBarrierSeq,
                },
              }
            : {}),
        });
      },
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

  getState = (): State => this.effectiveState;

  getConfirmedState = (): State => this.current;

  pending = (): readonly PendingAction[] => this.pendingSnapshot;

  newId = (): string => this.genId();

  collection = <T extends { id: string }>(name: string, options?: CollectionOptions): Collection<T> => {
    if (options?.merge) {
      const existing = this.collectionRules.get(name);
      if (existing) {
        if (!sameRules(existing, options.merge)) {
          throw new Error(`trunkstate: conflicting merge rules for collection "${name}"`);
        }
      } else {
        this.collectionRules.set(name, options.merge);
      }
    }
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
        if (this.pendingNotification) {
          this.recomputeEffective();
          this.emit();
        }
        if (this.historyPending) this.emitHistory();
        if (this.mainConfirmedPending) this.emitMainConfirmed();
      }
    }
  };

  action = <A extends unknown[], R>(name: string, fn: (...args: A) => R): ((...args: A) => R) => {
    const wrapped = (...args: A): R => this.batch(() => fn(...args));
    Object.defineProperty(wrapped, 'name', { value: name });
    return wrapped;
  };

  dispatch = (type: string, payload: unknown): TrunkEvent => {
    if (this.inOptimisticMutate) {
      throw new Error('trunkstate: cannot write directly to store inside optimistic mutate; use tx instead');
    }
    this.assertNotPendingOnly(type, payload);
    return this.appendToMain(type, payload);
  };

  /**
   * Applies optimistic changes immediately on top of confirmed state without
   * writing to the log, then confirms into main (in emission order) or rolls
   * back if `commit` rejects.
   */
  optimistic = <R>(
    mutate: (tx: OptimisticTx) => void,
    commit: () => Promise<R>,
  ): Promise<R> => {
    if (this.inOptimisticMutate) {
      throw new Error('trunkstate: nested optimistic() calls are not allowed');
    }

    const ops: OptimisticOp[] = [];
    let txState = this.effectiveState;
    const txCollections = new Map<string, Collection<any>>();
    const txHost: CollectionHost = {
      getState: () => txState,
      newId: () => this.genId(),
      dispatch: (type, payload) => {
        const fakeEvent: TrunkEvent = Object.freeze({
          seq: 0,
          id: '',
          ts: 0,
          type,
          payload,
          parent: 0,
          branchId: 'main',
        });
        txState = applyEvent(txState, fakeEvent);
        ops.push(Object.freeze({ type, payload }));
        return fakeEvent;
      },
    };
    const tx: OptimisticTx = {
      collection: <T extends { id: string }>(name: string) => {
        let c = txCollections.get(name);
        if (!c) {
          c = createCollection<T>(txHost, name);
          txCollections.set(name, c);
        }
        return c as Collection<T>;
      },
    };

    this.inOptimisticMutate = true;
    try {
      const ret = mutate(tx) as unknown;
      if (ret !== null && typeof ret === 'object' && typeof (ret as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(ret).catch(() => {});
        throw new Error('trunkstate: optimistic mutate callback must be synchronous');
      }
      if (typeof ret === 'function') {
        throw new Error('trunkstate: optimistic mutate callback must be synchronous');
      }
    } catch (err) {
      return Promise.reject(err);
    } finally {
      this.inOptimisticMutate = false;
    }

    if (ops.length === 0) {
      return Promise.resolve(undefined as R);
    }

    return new Promise<R>((resolve, reject) => {
      const entry: PendingEntry = {
        id: this.genId(),
        ops: Object.freeze(ops),
        epoch: this.importEpoch,
        status: 'pending',
        resolve,
        reject,
      };
      this.pendingQueue.push(entry);
      this.refreshPendingSnapshot();
      this.recomputeEffective();
      this.emit();

      let commitPromise: Promise<R>;
      try {
        commitPromise = Promise.resolve(commit());
      } catch (err) {
        this.rejectEntry(entry, err);
        return;
      }

      commitPromise.then(
        (res) => {
          if (entry.epoch !== this.importEpoch) return;
          entry.status = 'fulfilled';
          entry.result = res;
          this.drainPending();
        },
        (err) => {
          if (entry.epoch !== this.importEpoch) return;
          this.rejectEntry(entry, err);
        },
      );
    });
  };

  private rejectEntry(entry: PendingEntry, err: unknown): void {
    const idx = this.pendingQueue.indexOf(entry);
    if (idx === -1) return;
    this.pendingQueue.splice(idx, 1);
    this.refreshPendingSnapshot();
    this.recomputeEffective();
    this.emit();
    entry.reject(err);
    this.drainPending();
  }

  private drainPending(): void {
    while (this.pendingQueue.length > 0 && this.pendingQueue[0].status === 'fulfilled') {
      const entry = this.pendingQueue[0];
      if (!this.canApplyOpsToConfirmed(entry.ops)) {
        this.pendingQueue.shift();
        this.refreshPendingSnapshot();
        this.recomputeEffective();
        this.emit();
        entry.reject(
          new Error(
            'trunkstate: server confirmed optimistic action, but it could not be applied because a target document no longer exists',
          ),
        );
        continue;
      }

      this.pendingQueue.shift();
      this.refreshPendingSnapshot();
      this.batch(() => {
        for (const op of entry.ops) {
          this.appendToMain(op.type, op.payload);
        }
      });
      entry.resolve(entry.result);
    }
  }

  private canApplyOpsToConfirmed(ops: readonly OptimisticOp[]): boolean {
    let sim = this.current;
    for (const op of ops) {
      const parsed = splitType(op.type);
      if (!parsed) continue;
      const { collection, op: kind } = parsed;
      const p = op.payload as { id: string };
      const docs = sim[collection];
      if ((kind === 'update' || kind === 'remove') && (!docs || !hasOwn(docs, p.id))) {
        return false;
      }
      sim = applyEvent(sim, {
        seq: 0,
        id: '',
        ts: 0,
        type: op.type,
        payload: op.payload,
        parent: 0,
        branchId: 'main',
      });
    }
    return true;
  }

  private assertNotPendingOnly(type: string, payload: unknown): void {
    const parsed = splitType(type);
    if (!parsed) return;
    const { collection, op } = parsed;
    const id = (payload as { id: string }).id;
    const confirmedDocs = this.current[collection];
    const effectiveDocs = this.effectiveState[collection];
    const inConfirmed = Boolean(confirmedDocs && hasOwn(confirmedDocs, id));
    const inEffective = Boolean(effectiveDocs && hasOwn(effectiveDocs, id));

    if (!inConfirmed && inEffective) {
      if (op === 'insert') {
        throw new Error(
          `trunkstate: cannot insert "${collection}/${id}" because that id is reserved by a pending optimistic insert`,
        );
      }
      throw new Error(
        `trunkstate: cannot ${op} "${collection}/${id}" because it only exists in pending optimistic state`,
      );
    }
  }

  /** @internal */
  _getMergeRules(collection: string): Record<string, MergeRule> | undefined {
    return this.collectionRules.get(collection);
  }

  /** @internal */
  _getImportEpoch(): number {
    return this.importEpoch;
  }

  /** @internal */
  _getSyncState(): SyncStateSnapshot {
    return {
      cursor: this.syncStateData.cursor,
      outbox: this.syncStateData.outbox,
      serverState: this.syncStateData.serverState,
      remoteBarrierSeq: this.remoteBarrierSeq,
    };
  }

  /** @internal */
  _setSyncState(next: {
    cursor: number;
    outbox: readonly SyncMutation[];
    serverState: State;
  }): void {
    this.syncStateData = next;
    this._version++;
    this.notifyHistory();
  }

  /** @internal */
  _subscribeMainConfirmed(
    listener: (kind: 'write' | 'undo' | 'redo' | 'checkout' | 'import' | 'sync') => void,
  ): () => void {
    this.mainConfirmedListeners.add(listener);
    return () => {
      this.mainConfirmedListeners.delete(listener);
    };
  }

  /** @internal */
  _applyRemotePull(
    ops: readonly { type: string; payload: unknown }[],
    setBarrier: boolean,
    nextSync: { cursor: number; outbox: readonly SyncMutation[]; serverState: State },
  ): void {
    this.batch(() => {
      this.currentTransitionKind = 'sync';
      for (const op of ops) {
        this.appendToMain(op.type, op.payload, 'sync');
      }
      if (setBarrier) {
        this.remoteBarrierSeq = this.head;
      }
      this.syncStateData = nextSync;
      this._version++;
      this.historyPending = true;
      if (ops.length > 0) {
        this.mainConfirmedPending = true;
      }
    });
  }

  private appendToMain(
    type: string,
    payload: unknown,
    kind: 'write' | 'sync' = 'write',
  ): TrunkEvent {
    const { event, nextState } = this.append(
      type,
      payload,
      this.head,
      'main',
      this.current,
      this.tx ?? undefined,
    );
    this.preferred.set(event.parent, event.seq);
    this.head = event.seq;
    this.current = nextState;
    this.notify();
    this.notifyHistory();
    this.notifyMainConfirmed(kind);
    return event;
  }

  private refreshPendingSnapshot(): void {
    this.pendingSnapshot =
      this.pendingQueue.length === 0
        ? EMPTY_PENDING
        : Object.freeze(this.pendingQueue.map((e) => Object.freeze({ id: e.id, ops: e.ops })));
  }

  private recomputeEffective(): void {
    let state = this.current;
    for (const entry of this.pendingQueue) {
      for (const op of entry.ops) {
        state = applyEvent(state, {
          seq: 0,
          id: '',
          ts: 0,
          type: op.type,
          payload: op.payload,
          parent: 0,
          branchId: 'main',
        });
      }
    }
    this.effectiveState = state;
  }

  private append(
    type: string,
    payload: unknown,
    parent: Seq,
    branchId: string,
    parentState: State,
    tx?: string,
  ): { event: TrunkEvent; nextState: State } {
    const seq = this.events.length + 1;
    const event: TrunkEvent = Object.freeze({
      seq,
      id: this.genId(),
      ts: this.now(),
      type,
      payload,
      parent,
      branchId,
      ...(tx ? { tx } : {}),
    });

    this.events.push(event);
    this.depth[seq] = this.depth[parent] + 1;
    const siblings = this.children.get(parent);
    if (siblings) siblings.push(seq);
    else this.children.set(parent, [seq]);

    const nextState = applyEvent(parentState, event);
    this.maybeSnapshot(seq, nextState);
    this._version++;
    return { event, nextState };
  }

  private createBranch(parentId: string, base: Seq, baseState: State, name?: string): Branch {
    const id = this.genId();
    const info: BranchInfo = {
      id,
      name: name ?? id,
      base,
      head: base,
      parent: parentId,
      status: 'open',
    };
    const branch = new Branch(this.bridge, info, baseState);
    this.branchList.push(branch);
    this.branchMap.set(id, branch);
    this._version++;
    this.notifyHistory();
    return branch;
  }

  private mergeBranch(branch: Branch, opts?: MergeOptions): MergeResult {
    const isMainParent = branch.parent === 'main';
    const parentBranch = isMainParent ? undefined : this.branchMap.get(branch.parent);
    if (!isMainParent && (!parentBranch || parentBranch.status() !== 'open')) {
      throw new Error(`trunkstate: cannot merge branch "${branch.name}" because its parent is not open`);
    }

    const targetHead = isMainParent ? this.head : parentBranch!.head();
    const lca = this.findLca(targetHead, branch.head());
    const base = this.stateAt(lca);
    const ours = this.pathBetween(lca, targetHead);
    const theirs = this.pathBetween(lca, branch.head());

    const plan = planMerge({
      base,
      ours,
      theirs,
      rules: (collection) => this.collectionRules.get(collection),
      onConflict: opts?.onConflict ?? this.defaultOnConflict,
    });

    if (isMainParent) {
      this.batch(() => {
        for (const ev of plan.events) {
          this.appendToMain(ev.type, ev.payload);
        }
        branch.setStatus('merged');
        this._version++;
        this.historyPending = true;
      });
    } else {
      if (plan.events.length > 0) {
        const tx = this.genId();
        for (const ev of plan.events) {
          parentBranch!.appendDirect(ev.type, ev.payload, tx);
        }
      }
      branch.setStatus('merged');
      this._version++;
      if (plan.events.length > 0) parentBranch!.emit();
      this.notifyHistory();
    }

    branch.emit();
    return { applied: plan.events.length, conflicts: plan.conflicts };
  }

  private discardBranch(branch: Branch): void {
    const discarded: Branch[] = [];
    const collect = (b: Branch) => {
      for (const child of this.branchList) {
        if (child.parent === b.id && child.status() === 'open') {
          collect(child);
        }
      }
      b.setStatus('discarded');
      discarded.push(b);
    };
    collect(branch);

    this._version++;
    for (const b of discarded) b.emit();
    this.notifyHistory();
  }

  private findLca(a: Seq, b: Seq): Seq {
    let x = a;
    let y = b;
    while (this.depth[x] > this.depth[y]) x = this.event(x).parent;
    while (this.depth[y] > this.depth[x]) y = this.event(y).parent;
    while (x !== y) {
      x = this.event(x).parent;
      y = this.event(y).parent;
    }
    return x;
  }

  private pathBetween(ancestor: Seq, desc: Seq): TrunkEvent[] {
    const path: TrunkEvent[] = [];
    let cur = desc;
    while (cur !== ancestor) {
      const e = this.event(cur);
      path.push(e);
      cur = e.parent;
    }
    path.reverse();
    return path;
  }

  private event(seq: Seq): TrunkEvent {
    return this.events[seq - 1];
  }

  private nextOf(seq: Seq): Seq | undefined {
    const lane = seq === ROOT ? 'main' : this.event(seq).branchId;
    const pref = this.preferred.get(seq);
    if (pref !== undefined) {
      const b = this.event(pref).branchId;
      if (b === 'main' || b === lane) return pref;
    }
    const kids = this.children.get(seq);
    if (!kids) return undefined;
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i];
      const b = this.event(child).branchId;
      if (b === 'main' || b === lane) return child;
    }
    return undefined;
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

  private canUndo(): boolean {
    return this.head !== ROOT && this.head > this.remoteBarrierSeq;
  }

  private isDescendantOf(seq: Seq, ancestor: Seq): boolean {
    let cur = seq;
    while (cur > ancestor) {
      cur = this.event(cur).parent;
    }
    return cur === ancestor;
  }

  private moveTo(seq: Seq, kind: 'undo' | 'redo' | 'checkout' = 'checkout'): void {
    if (seq === this.head) return;
    this.head = seq;
    this.current = this.stateAt(seq);
    this._version++;
    this.notify();
    this.notifyHistory();
    this.notifyMainConfirmed(kind);
  }

  private undo(): boolean {
    if (!this.canUndo()) return false;
    const tx = this.event(this.head).tx;
    let node = this.head;
    do {
      const e = this.event(node);
      if (e.branchId === 'main') {
        this.preferred.set(e.parent, node);
      }
      node = e.parent;
    } while (
      tx !== undefined &&
      node !== ROOT &&
      node > this.remoteBarrierSeq &&
      this.event(node).tx === tx
    );
    this.moveTo(node, 'undo');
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
    this.moveTo(node, 'redo');
    return true;
  }

  private tips(): TipInfo[] {
    const mainEvents = this.events.filter((e) => e.branchId === 'main');
    if (mainEvents.length === 0) return [{ seq: ROOT, depth: 0 }];
    return mainEvents
      .filter((e) => {
        const kids = this.children.get(e.seq);
        return !kids || !kids.some((k) => this.event(k).branchId === 'main');
      })
      .map((e) => ({ seq: e.seq, depth: this.depth[e.seq] }));
  }

  private importLog(json: string): void {
    const data = JSON.parse(json) as {
      version?: number;
      head?: Seq;
      events?: TrunkEvent[];
      branches?: BranchInfo[];
      preferred?: [Seq, Seq][];
      syncState?: SyncStateSnapshot;
    };
    if (
      (data.version !== 1 && data.version !== 2) ||
      !Array.isArray(data.events) ||
      typeof data.head !== 'number'
    ) {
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

    const incomingBranches: BranchInfo[] = [];
    if (data.version === 2) {
      if (!Array.isArray(data.branches)) {
        throw new Error('trunkstate: malformed log branches');
      }
      const ids = new Set<string>(['main']);
      for (const b of data.branches) {
        if (
          typeof b?.id !== 'string' ||
          !b.id ||
          b.id === 'main' ||
          ids.has(b.id) ||
          typeof b.name !== 'string' ||
          !Number.isInteger(b.base) ||
          b.base < 0 ||
          b.base > events.length ||
          !Number.isInteger(b.head) ||
          b.head < 0 ||
          b.head > events.length ||
          (b.status !== 'open' && b.status !== 'merged' && b.status !== 'discarded') ||
          typeof b.parent !== 'string'
        ) {
          throw new Error('trunkstate: malformed branch entry');
        }
        if (!ids.has(b.parent)) {
          throw new Error(`trunkstate: branch "${b.id}" references missing parent "${b.parent}"`);
        }
        ids.add(b.id);
        incomingBranches.push(b);
      }
    }

    const incomingPreferred: [Seq, Seq][] = [];
    if (data.preferred !== undefined) {
      if (!Array.isArray(data.preferred)) {
        throw new Error('trunkstate: malformed preferred entries');
      }
      for (const pair of data.preferred) {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          !Number.isInteger(pair[0]) ||
          !Number.isInteger(pair[1]) ||
          pair[0] < 0 ||
          pair[0] > events.length ||
          pair[1] < 1 ||
          pair[1] > events.length
        ) {
          throw new Error('trunkstate: malformed preferred entry');
        }
        const childEvent = events[pair[1] - 1];
        if (childEvent.parent !== pair[0] || childEvent.branchId !== 'main') {
          throw new Error('trunkstate: preferred target does not match main parent');
        }
        incomingPreferred.push([pair[0], pair[1]]);
      }
    }

    let incomingSync: SyncStateSnapshot = {
      cursor: 0,
      outbox: [],
      serverState: EMPTY_STATE,
      remoteBarrierSeq: ROOT,
    };
    if (data.syncState !== undefined) {
      const s = data.syncState;
      if (
        !s ||
        typeof s !== 'object' ||
        !Number.isInteger(s.cursor) ||
        s.cursor < 0 ||
        !Number.isInteger(s.remoteBarrierSeq) ||
        s.remoteBarrierSeq < 0 ||
        s.remoteBarrierSeq > events.length ||
        !Array.isArray(s.outbox) ||
        !s.serverState ||
        typeof s.serverState !== 'object'
      ) {
        throw new Error('trunkstate: malformed syncState');
      }
      if (s.remoteBarrierSeq > 0 && events[s.remoteBarrierSeq - 1].branchId !== 'main') {
        throw new Error('trunkstate: remoteBarrierSeq must point to a main event');
      }
      incomingSync = {
        cursor: s.cursor,
        outbox: s.outbox,
        serverState: s.serverState,
        remoteBarrierSeq: s.remoteBarrierSeq,
      };
    }

    this.importEpoch++;
    this.pendingQueue.length = 0;
    this.refreshPendingSnapshot();

    this.events.length = 0;
    this.depth = [0];
    this.children = new Map();
    this.preferred = new Map();
    this.snapshots = new Map();
    this.branchList.length = 0;
    this.branchMap.clear();

    for (const raw of events) {
      const e = Object.freeze({ ...raw });
      this.events.push(e);
      this.depth[e.seq] = this.depth[e.parent] + 1;
      const sib = this.children.get(e.parent);
      if (sib) sib.push(e.seq);
      else this.children.set(e.parent, [e.seq]);
    }

    for (const b of incomingBranches) {
      const branch = new Branch(this.bridge, { ...b }, this.stateAt(b.head));
      this.branchList.push(branch);
      this.branchMap.set(b.id, branch);
    }

    for (const [parent, child] of incomingPreferred) {
      this.preferred.set(parent, child);
    }

    this.head = data.head;
    this.current = this.stateAt(this.head);
    this.remoteBarrierSeq = incomingSync.remoteBarrierSeq;
    this.syncStateData = {
      cursor: incomingSync.cursor,
      outbox: incomingSync.outbox,
      serverState: incomingSync.serverState,
    };
    this._version++;
    this.notify();
    this.notifyHistory();
    this.notifyMainConfirmed('import');
  }

  private notifyMainConfirmed(
    kind: 'write' | 'undo' | 'redo' | 'checkout' | 'import' | 'sync',
  ): void {
    this.currentTransitionKind = kind;
    if (this.txNesting > 0) this.mainConfirmedPending = true;
    else this.emitMainConfirmed();
  }

  private emitMainConfirmed(): void {
    this.mainConfirmedPending = false;
    const kind = this.currentTransitionKind;
    for (const l of [...this.mainConfirmedListeners]) {
      try {
        l(kind);
      } catch (err) {
        this.handleListenerError(err);
      }
    }
  }

  private notify(): void {
    if (this.txNesting > 0) this.pendingNotification = true;
    else {
      this.recomputeEffective();
      this.emit();
    }
  }

  private notifyHistory(): void {
    if (this.txNesting > 0) this.historyPending = true;
    else this.emitHistory();
  }

  private handleListenerError(err: unknown): void {
    if (this.onListenerError) {
      try {
        this.onListenerError(err);
      } catch (handlerErr) {
        queueMicrotask(() => {
          throw handlerErr;
        });
      }
    } else {
      queueMicrotask(() => {
        throw err;
      });
    }
  }

  private emit(): void {
    this.pendingNotification = false;
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch (err) {
        this.handleListenerError(err);
      }
    }
  }

  private emitHistory(): void {
    this.historyPending = false;
    for (const l of [...this.historyListeners]) {
      try {
        l();
      } catch (err) {
        this.handleListenerError(err);
      }
    }
  }
}

export function createStore(opts?: StoreOptions): Store {
  return new Store(opts);
}
