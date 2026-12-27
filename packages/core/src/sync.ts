import { EMPTY_STATE, applyEvent } from './reducer';
import type { Store } from './store';
import type {
  MergeRule,
  State,
  SyncMutation,
  SyncOp,
  SyncPullResult,
  SyncPushResult,
  SyncServerEntry,
  SyncTransport,
  SyncWarning,
} from './types';

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const arrB = b as unknown[];
    if (a.length !== arrB.length) return false;
    return a.every((v, i) => deepEqual(v, arrB[i]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  if (keysA.length !== Object.keys(objB).length) return false;
  return keysA.every((k) => hasOwn(objB, k) && deepEqual(objA[k], objB[k]));
}

function applySyncOps(base: State, ops: readonly SyncOp[]): State {
  let state = base;
  for (const op of ops) {
    if (op.kind === 'insert') {
      state = applyEvent(state, {
        seq: 0,
        id: '',
        ts: 0,
        type: `${op.collection}/insert`,
        payload: { id: op.id, doc: op.doc },
        parent: 0,
        branchId: 'main',
      });
    } else if (op.kind === 'remove') {
      state = applyEvent(state, {
        seq: 0,
        id: '',
        ts: 0,
        type: `${op.collection}/remove`,
        payload: { id: op.id },
        parent: 0,
        branchId: 'main',
      });
    } else if (op.kind === 'set') {
      state = applyEvent(state, {
        seq: 0,
        id: '',
        ts: 0,
        type: `${op.collection}/update`,
        payload: { id: op.id, patch: { [op.field]: op.value } },
        parent: 0,
        branchId: 'main',
      });
    } else if (op.kind === 'delta') {
      const curDoc = state[op.collection]?.[op.id] as Record<string, unknown> | undefined;
      if (!curDoc) continue;
      const nextVal = Number(curDoc[op.field] ?? 0) + op.delta;
      state = applyEvent(state, {
        seq: 0,
        id: '',
        ts: 0,
        type: `${op.collection}/update`,
        payload: { id: op.id, patch: { [op.field]: nextVal } },
        parent: 0,
        branchId: 'main',
      });
    }
  }
  return state;
}

function diffStates(
  prevState: State,
  nextState: State,
  rulesOf: (collection: string) => Record<string, MergeRule> | undefined,
  includeExpected: boolean,
): SyncOp[] {
  const ops: SyncOp[] = [];
  const collections = new Set([...Object.keys(prevState), ...Object.keys(nextState)]);

  for (const col of collections) {
    const prevDocs = prevState[col] ?? {};
    const nextDocs = nextState[col] ?? {};
    if (prevDocs === nextDocs) continue;

    const colRules = rulesOf(col);
    const ids = new Set([...Object.keys(prevDocs), ...Object.keys(nextDocs)]);

    for (const id of ids) {
      const prevDoc = prevDocs[id] as Record<string, unknown> | undefined;
      const nextDoc = nextDocs[id] as Record<string, unknown> | undefined;
      if (prevDoc === nextDoc) continue;

      if (!prevDoc && nextDoc) {
        ops.push({ kind: 'insert', collection: col, id, doc: nextDoc });
      } else if (prevDoc && !nextDoc) {
        ops.push({
          kind: 'remove',
          collection: col,
          id,
          ...(includeExpected ? { expectedDoc: prevDoc } : {}),
        });
      } else if (prevDoc && nextDoc) {
        const fields = new Set([...Object.keys(prevDoc), ...Object.keys(nextDoc)]);
        for (const field of fields) {
          if (field === 'id') continue;
          const prevVal = prevDoc[field];
          const nextVal = nextDoc[field];
          if (deepEqual(prevVal, nextVal)) continue;

          const rule = colRules?.[field];
          if (rule === 'sum') {
            ops.push({
              kind: 'delta',
              collection: col,
              id,
              field,
              delta: Number(nextVal ?? 0) - Number(prevVal ?? 0),
            });
          } else {
            ops.push({
              kind: 'set',
              collection: col,
              id,
              field,
              value: nextVal,
              ...(rule ? { rule } : {}),
              ...(includeExpected ? { expected: prevVal, hasExpected: true } : {}),
            });
          }
        }
      }
    }
  }

  return ops;
}

function stateToReducerOps(
  fromState: State,
  toState: State,
): Array<{ type: string; payload: unknown }> {
  const ops: Array<{ type: string; payload: unknown }> = [];
  const collections = new Set([...Object.keys(fromState), ...Object.keys(toState)]);

  for (const col of collections) {
    const prevDocs = fromState[col] ?? {};
    const nextDocs = toState[col] ?? {};
    if (prevDocs === nextDocs) continue;

    const ids = new Set([...Object.keys(prevDocs), ...Object.keys(nextDocs)]);
    for (const id of ids) {
      const prevDoc = prevDocs[id] as Record<string, unknown> | undefined;
      const nextDoc = nextDocs[id] as Record<string, unknown> | undefined;
      if (prevDoc === nextDoc) continue;

      if (!prevDoc && nextDoc) {
        ops.push({ type: `${col}/insert`, payload: { id, doc: nextDoc } });
      } else if (prevDoc && !nextDoc) {
        ops.push({ type: `${col}/remove`, payload: { id } });
      } else if (prevDoc && nextDoc) {
        const patch: Record<string, unknown> = {};
        let changed = false;
        for (const field of new Set([...Object.keys(prevDoc), ...Object.keys(nextDoc)])) {
          if (field === 'id') continue;
          if (!deepEqual(prevDoc[field], nextDoc[field])) {
            patch[field] = nextDoc[field];
            changed = true;
          }
        }
        if (changed) {
          ops.push({ type: `${col}/update`, payload: { id, patch } });
        }
      }
    }
  }

  return ops;
}

export interface MemoryServer {
  transport(): SyncTransport;
  setOnline(online: boolean): void;
  dropNextResponse(): void;
}

/**
 * In-memory simulated sync server for offline-sync tests. Assigns monotonically
 * increasing server versions and guarantees idempotency per mutationId.
 */
export function memoryServer(): MemoryServer {
  let online = true;
  let dropNext = false;
  let serverVersion = 0;
  let serverState: State = EMPTY_STATE;

  const entries: SyncServerEntry[] = [];
  const processed = new Map<string, SyncPushResult>();
  const fieldMeta = new Map<string, { version: number; clientId: string }>();

  const metaKey = (col: string, id: string, field: string) => `${col}\0${id}\0${field}`;

  const assertOnline = () => {
    if (!online) throw new Error('trunkstate: server is offline');
  };

  const applyMutation = (mutation: SyncMutation): SyncPushResult => {
    const existing = processed.get(mutation.mutationId);
    if (existing) return existing;

    const nextVersion = serverVersion + 1;
    const warnings: SyncWarning[] = [];
    const effectiveOps: SyncOp[] = [];

    for (const op of mutation.ops) {
      if (op.kind === 'insert') {
        const curDoc = serverState[op.collection]?.[op.id];
        if (curDoc) {
          warnings.push({
            code: 'doc-exists',
            mutationId: mutation.mutationId,
            collection: op.collection,
            id: op.id,
          });
          continue;
        }
        serverState = applySyncOps(serverState, [op]);
        for (const field of Object.keys(op.doc)) {
          if (field !== 'id') {
            fieldMeta.set(metaKey(op.collection, op.id, field), {
              version: nextVersion,
              clientId: mutation.clientId,
            });
          }
        }
        effectiveOps.push(op);
      } else if (op.kind === 'remove') {
        const curDoc = serverState[op.collection]?.[op.id] as Record<string, unknown> | undefined;
        if (!curDoc) continue;
        if (op.expectedDoc && !deepEqual(curDoc, op.expectedDoc)) {
          warnings.push({
            code: 'stale-expected',
            mutationId: mutation.mutationId,
            collection: op.collection,
            id: op.id,
          });
          continue;
        }
        serverState = applySyncOps(serverState, [{ kind: 'remove', collection: op.collection, id: op.id }]);
        effectiveOps.push({ kind: 'remove', collection: op.collection, id: op.id });
      } else if (op.kind === 'delta') {
        const curDoc = serverState[op.collection]?.[op.id] as Record<string, unknown> | undefined;
        if (!curDoc) {
          warnings.push({
            code: 'doc-deleted',
            mutationId: mutation.mutationId,
            collection: op.collection,
            id: op.id,
            field: op.field,
          });
          continue;
        }
        serverState = applySyncOps(serverState, [op]);
        fieldMeta.set(metaKey(op.collection, op.id, op.field), {
          version: nextVersion,
          clientId: mutation.clientId,
        });
        effectiveOps.push(op);
      } else if (op.kind === 'set') {
        const curDoc = serverState[op.collection]?.[op.id] as Record<string, unknown> | undefined;
        if (!curDoc) {
          warnings.push({
            code: 'doc-deleted',
            mutationId: mutation.mutationId,
            collection: op.collection,
            id: op.id,
            field: op.field,
          });
          continue;
        }
        if (op.hasExpected && !deepEqual(curDoc[op.field], op.expected)) {
          warnings.push({
            code: 'stale-expected',
            mutationId: mutation.mutationId,
            collection: op.collection,
            id: op.id,
            field: op.field,
          });
          continue;
        }

        let nextVal = op.value;
        if (op.rule === 'or') {
          const meta = fieldMeta.get(metaKey(op.collection, op.id, op.field));
          if (meta && meta.clientId !== mutation.clientId && meta.version > mutation.baseVersion) {
            nextVal = Boolean(curDoc[op.field]) || Boolean(op.value);
          }
        }

        const effectiveOp: SyncOp = {
          kind: 'set',
          collection: op.collection,
          id: op.id,
          field: op.field,
          value: nextVal,
        };
        serverState = applySyncOps(serverState, [effectiveOp]);
        fieldMeta.set(metaKey(op.collection, op.id, op.field), {
          version: nextVersion,
          clientId: mutation.clientId,
        });
        effectiveOps.push(effectiveOp);
      }
    }

    serverVersion = nextVersion;
    entries.push({
      serverVersion,
      mutationId: mutation.mutationId,
      clientId: mutation.clientId,
      ops: effectiveOps,
    });
    const result: SyncPushResult = { serverVersion, warnings };
    processed.set(mutation.mutationId, result);
    return result;
  };

  return {
    setOnline(value) {
      online = value;
    },
    dropNextResponse() {
      dropNext = true;
    },
    transport(): SyncTransport {
      return {
        async push(mutation) {
          assertOnline();
          const result = applyMutation(mutation);
          if (dropNext) {
            dropNext = false;
            throw new Error('trunkstate: simulated lost push response');
          }
          return result;
        },
        async pull(sinceVersion): Promise<SyncPullResult> {
          assertOnline();
          return {
            serverVersion,
            entries: entries.filter((e) => e.serverVersion > sinceVersion),
          };
        },
      };
    },
  };
}

export interface SyncOptions {
  transport: SyncTransport;
  clientId: string;
  onError?: (error: unknown) => void;
}

export interface SyncStatus {
  readonly pending: number;
  readonly cursor: number;
  readonly lastError: unknown;
}

export interface SyncHandle {
  now(): Promise<void>;
  status(): SyncStatus;
  stop(): void;
}

/**
 * Synchronizes confirmed `main` state with a SyncTransport using a persistent
 * outbox and server-ordered cursor.
 */
export function createSync(store: Store, options: SyncOptions): SyncHandle {
  const { transport, clientId, onError } = options;

  let stopped = false;
  let lastError: unknown = null;
  let inFlight: Promise<void> | null = null;

  const initial = store._getSyncState();
  let cursor = initial.cursor;
  let serverState = initial.serverState;
  let outbox: SyncMutation[] = [...initial.outbox];
  let expectedClientState = applySyncOps(
    serverState,
    outbox.flatMap((m) => m.ops),
  );

  const rulesOf = (col: string) => store._getMergeRules(col);

  const catchUpInitial = () => {
    const ops = diffStates(expectedClientState, store.getConfirmedState(), rulesOf, false);
    if (ops.length > 0) {
      outbox = [
        ...outbox,
        { mutationId: store.newId(), clientId, baseVersion: cursor, ops },
      ];
      expectedClientState = store.getConfirmedState();
      store._setSyncState({ cursor, outbox, serverState });
    }
  };

  catchUpInitial();

  const unsubscribe = store._subscribeMainConfirmed((kind) => {
    if (stopped || kind === 'sync') return;
    if (kind === 'import') {
      const snap = store._getSyncState();
      cursor = snap.cursor;
      serverState = snap.serverState;
      outbox = [...snap.outbox];
      expectedClientState = applySyncOps(
        serverState,
        outbox.flatMap((m) => m.ops),
      );
      catchUpInitial();
      return;
    }

    const includeExpected = kind === 'undo' || kind === 'redo' || kind === 'checkout';
    const ops = diffStates(expectedClientState, store.getConfirmedState(), rulesOf, includeExpected);
    if (ops.length === 0) return;

    outbox = [
      ...outbox,
      { mutationId: store.newId(), clientId, baseVersion: cursor, ops },
    ];
    expectedClientState = store.getConfirmedState();
    store._setSyncState({ cursor, outbox, serverState });
  });

  async function runNow(): Promise<void> {
    if (stopped) return;
    const epoch = store._getImportEpoch();

    try {
      const toPush = [...outbox];
      for (const m of toPush) {
        const res = await transport.push(m);
        if (stopped || epoch !== store._getImportEpoch()) return;
        for (const w of res.warnings) {
          onError?.(w);
        }
        outbox = outbox.filter((item) => item.mutationId !== m.mutationId);
      }

      const pullRes = await transport.pull(cursor);
      if (stopped || epoch !== store._getImportEpoch()) return;

      let hasForeignChanges = false;
      for (const entry of pullRes.entries) {
        const prevServer = serverState;
        serverState = applySyncOps(serverState, entry.ops);
        if (entry.clientId !== clientId && !deepEqual(prevServer, serverState)) {
          hasForeignChanges = true;
        }
        outbox = outbox.filter((item) => item.mutationId !== entry.mutationId);
      }
      cursor = pullRes.serverVersion;

      const targetState = applySyncOps(
        serverState,
        outbox.flatMap((m) => m.ops),
      );
      const reducerOps = stateToReducerOps(store.getConfirmedState(), targetState);

      if (
        reducerOps.length > 0 ||
        hasForeignChanges ||
        toPush.length > 0 ||
        pullRes.entries.length > 0
      ) {
        store._applyRemotePull(reducerOps, hasForeignChanges && reducerOps.length > 0, {
          cursor,
          outbox,
          serverState,
        });
        expectedClientState = store.getConfirmedState();
      }

      lastError = null;
    } catch (err) {
      if (stopped || epoch !== store._getImportEpoch()) return;
      lastError = err;
      onError?.(err);
    }
  }

  return {
    now() {
      if (inFlight) return inFlight;
      inFlight = runNow().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
    status() {
      return {
        pending: outbox.length,
        cursor,
        lastError,
      };
    },
    stop() {
      stopped = true;
      unsubscribe();
    },
  };
}
