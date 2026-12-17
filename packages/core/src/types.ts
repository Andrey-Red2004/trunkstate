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

export interface CollectionOptions {
  merge?: Record<string, MergeRule>;
}

export interface StoreOptions {
  snapshotEvery?: number;
  now?: () => number;
  genId?: () => string;
}

export interface TipInfo {
  seq: Seq;
  depth: number;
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
  export(): string;
  import(json: string): void;
  stats(): { events: number; snapshots: number };
}
