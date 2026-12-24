export type Seq = number;
export const ROOT: Seq = 0;

export type CollectionState = Readonly<Record<string, unknown>>;
export type State = Readonly<Record<string, CollectionState>>;

/**
 * An immutable event in the branching history. Starting a new action after
 * undo creates another path, so earlier history remains available.
 */
export interface TrunkEvent<P = unknown> {
  readonly seq: Seq;
  readonly id: string;
  readonly ts: number;
  readonly type: string;
  readonly payload: P;
  readonly parent: Seq;
  readonly branchId: string;
  readonly tx?: string;
}

export type MergeRule = 'last-write-wins' | 'or' | 'sum';
export type OnConflict = 'last-write-wins' | 'error';

export interface CollectionOptions {
  merge?: Record<string, MergeRule>;
}

export interface StoreOptions {
  snapshotEvery?: number;
  now?: () => number;
  genId?: () => string;
  onConflict?: OnConflict;
  onListenerError?: (error: unknown) => void;
}

export interface TipInfo {
  seq: Seq;
  depth: number;
}

/** Minimal host contract shared by Store and Branch for collections. */
export interface CollectionHost {
  getState(): State;
  dispatch(type: string, payload: unknown): TrunkEvent;
  newId(): string;
}

export interface OptimisticOp {
  readonly type: string;
  readonly payload: unknown;
}

export interface PendingAction {
  readonly id: string;
  readonly ops: readonly OptimisticOp[];
}

/** Transaction handle passed to store.optimistic() mutate callback. */
export interface OptimisticTx {
  collection<T extends { id: string }>(
    name: string,
  ): {
    readonly name: string;
    readonly options: Readonly<CollectionOptions>;
    insert(doc: Omit<T, 'id'> & { id?: string }): string;
    update(id: string, patch: Partial<Omit<T, 'id'>>): void;
    remove(id: string): void;
    get(id: string): T | undefined;
    all(): T[];
    byId(): Readonly<Record<string, T>>;
  };
}

export type BranchStatus = 'open' | 'merged' | 'discarded';

export interface BranchInfo {
  readonly id: string;
  readonly name: string;
  readonly base: Seq;
  readonly head: Seq;
  readonly parent: string;
  readonly status: BranchStatus;
}

export interface MergeConflict {
  collection: string;
  id: string;
  field: string | null;
  kind: 'field' | 'update-vs-remove' | 'remove-vs-update';
  resolution: 'ours' | 'theirs' | 'or' | 'sum' | 'unresolved';
}

export interface MergeOptions {
  onConflict?: OnConflict;
}

export interface MergeResult {
  applied: number;
  conflicts: MergeConflict[];
}

/** Move through the history and inspect states without changing the event log. */
export interface History {
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  head(): Seq;
  checkout(seq: Seq): void;
  stateAt(seq: Seq): State;
  log(): readonly TrunkEvent[];
  tips(): TipInfo[];
  version(): number;
  subscribe(listener: () => void): () => void;
  branch(name?: string): BranchHandle;
  branches(): BranchInfo[];
  getBranch(id: string): BranchHandle | undefined;
  export(): string;
  import(json: string): void;
  stats(): { events: number; snapshots: number };
}

/** A named lane in the event tree that isolates changes until merged or discarded. */
export interface BranchHandle {
  readonly id: string;
  readonly name: string;
  readonly base: Seq;
  readonly parent: string;
  head(): Seq;
  status(): BranchStatus;
  getState(): State;
  subscribe(listener: () => void): () => void;
  collection<T extends { id: string }>(
    name: string,
  ): {
    readonly name: string;
    readonly options: Readonly<CollectionOptions>;
    insert(doc: Omit<T, 'id'> & { id?: string }): string;
    update(id: string, patch: Partial<Omit<T, 'id'>>): void;
    remove(id: string): void;
    get(id: string): T | undefined;
    all(): T[];
    byId(): Readonly<Record<string, T>>;
  };
  branch(name?: string): BranchHandle;
  merge(opts?: MergeOptions): MergeResult;
  discard(): void;
}
