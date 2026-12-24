import { createCollection, type Collection } from './collection';
import type {
  BranchHandle,
  BranchInfo,
  BranchStatus,
  CollectionHost,
  MergeOptions,
  MergeResult,
  Seq,
  State,
  TrunkEvent,
} from './types';

export interface BranchStoreBridge {
  append(
    type: string,
    payload: unknown,
    parent: Seq,
    branchId: string,
    parentState: State,
    tx?: string,
  ): { event: TrunkEvent; nextState: State };
  newId(): string;
  notifyHistory(): void;
  onListenerError(err: unknown): void;
  assertCanWriteBranch(type: string, payload: unknown): void;
  createBranch(parentId: string, base: Seq, baseState: State, name?: string): Branch;
  mergeBranch(branch: Branch, opts?: MergeOptions): MergeResult;
  discardBranch(branch: Branch): void;
}

/**
 * A named lane in the store's event tree. Reads and writes are isolated from
 * main and other branches until merged or discarded.
 */
export class Branch implements BranchHandle, CollectionHost {
  readonly id: string;
  readonly name: string;
  readonly base: Seq;
  readonly parent: string;

  private _head: Seq;
  private _current: State;
  private _status: BranchStatus;
  private readonly bridge: BranchStoreBridge;
  private readonly collections = new Map<string, Collection<any>>();
  private readonly listeners = new Set<() => void>();

  constructor(
    bridge: BranchStoreBridge,
    info: BranchInfo,
    initialState: State,
  ) {
    this.bridge = bridge;
    this.id = info.id;
    this.name = info.name;
    this.base = info.base;
    this.parent = info.parent;
    this._head = info.head;
    this._status = info.status;
    this._current = initialState;
  }

  head = (): Seq => this._head;
  status = (): BranchStatus => this._status;
  getState = (): State => this._current;
  newId = (): string => this.bridge.newId();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** @internal */
  emit(): void {
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch (err) {
        this.bridge.onListenerError(err);
      }
    }
  }

  info(): BranchInfo {
    return {
      id: this.id,
      name: this.name,
      base: this.base,
      head: this._head,
      parent: this.parent,
      status: this._status,
    };
  }

  /** @internal */
  setStatus(status: BranchStatus): void {
    this._status = status;
  }

  /** @internal */
  appendDirect(type: string, payload: unknown, tx?: string): TrunkEvent {
    const { event, nextState } = this.bridge.append(
      type,
      payload,
      this._head,
      this.id,
      this._current,
      tx,
    );
    this._head = event.seq;
    this._current = nextState;
    return event;
  }

  private assertOpen(action: string): void {
    if (this._status !== 'open') {
      throw new Error(`trunkstate: cannot ${action} on ${this._status} branch "${this.name}"`);
    }
  }

  dispatch = (type: string, payload: unknown): TrunkEvent => {
    this.assertOpen('write');
    this.bridge.assertCanWriteBranch(type, payload);
    const event = this.appendDirect(type, payload);
    this.emit();
    this.bridge.notifyHistory();
    return event;
  };

  collection = <T extends { id: string }>(name: string): Collection<T> => {
    let c = this.collections.get(name);
    if (!c) {
      c = createCollection<T>(this, name);
      this.collections.set(name, c);
    }
    return c as Collection<T>;
  };

  branch = (name?: string): BranchHandle => {
    this.assertOpen('branch');
    return this.bridge.createBranch(this.id, this._head, this._current, name);
  };

  merge = (opts?: MergeOptions): MergeResult => {
    this.assertOpen('merge');
    return this.bridge.mergeBranch(this, opts);
  };

  discard = (): void => {
    this.assertOpen('discard');
    this.bridge.discardBranch(this);
  };
}
