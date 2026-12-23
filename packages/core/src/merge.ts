import { applyEvent, splitType } from './reducer';
import type { MergeConflict, MergeRule, OnConflict, Seq, State, TrunkEvent } from './types';

export interface PlanMergeInput {
  base: State;
  ours: readonly TrunkEvent[];
  theirs: readonly TrunkEvent[];
  rules: (collection: string) => Record<string, MergeRule> | undefined;
  onConflict: OnConflict;
}

export interface PlannedEvent {
  type: string;
  payload: unknown;
}

export interface PlanMergeOutput {
  events: PlannedEvent[];
  conflicts: MergeConflict[];
}

export class MergeConflictError extends Error {
  readonly conflicts: MergeConflict[];

  constructor(conflicts: MergeConflict[]) {
    super(`trunkstate: ${conflicts.length} unresolved merge conflict(s)`);
    this.name = 'MergeConflictError';
    this.conflicts = conflicts;
  }
}

interface Stamp {
  ts: number;
  seq: Seq;
}

interface OursDocTrack {
  touchedFields: Map<string, Stamp>;
  latestWrite: Stamp | null;
  removed: Stamp | null;
}

const isNewer = (a: Stamp, b: Stamp): boolean =>
  a.ts > b.ts || (a.ts === b.ts && a.seq > b.seq);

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

const docKey = (collection: string, id: string): string => `${collection}\0${id}`;

function getOrCreateTrack(map: Map<string, OursDocTrack>, key: string): OursDocTrack {
  let track = map.get(key);
  if (!track) {
    track = { touchedFields: new Map(), latestWrite: null, removed: null };
    map.set(key, track);
  }
  return track;
}

function trackOurs(base: State, ours: readonly TrunkEvent[]): {
  oursState: State;
  tracks: Map<string, OursDocTrack>;
} {
  let state = base;
  const tracks = new Map<string, OursDocTrack>();

  for (const e of ours) {
    state = applyEvent(state, e);
    const parsed = splitType(e.type);
    if (!parsed) continue;
    const { collection, op } = parsed;
    const p = e.payload as { id: string; doc?: Record<string, unknown>; patch?: Record<string, unknown> };
    const track = getOrCreateTrack(tracks, docKey(collection, p.id));
    const stamp: Stamp = { ts: e.ts, seq: e.seq };

    if (op === 'insert' && p.doc) {
      track.removed = null;
      track.latestWrite = stamp;
      for (const field of Object.keys(p.doc)) {
        if (field !== 'id') track.touchedFields.set(field, stamp);
      }
    } else if (op === 'update' && p.patch) {
      track.latestWrite = stamp;
      for (const field of Object.keys(p.patch)) {
        if (field !== 'id') track.touchedFields.set(field, stamp);
      }
    } else if (op === 'remove') {
      track.removed = stamp;
      track.latestWrite = null;
      track.touchedFields.clear();
    }
  }

  return { oursState: state, tracks };
}

/**
 * Computes a three-way field-level merge plan without mutating any state.
 * Throws MergeConflictError if any conflict remains unresolved under 'error' policy.
 */
export function planMerge(input: PlanMergeInput): PlanMergeOutput {
  const { base, ours, theirs, rules, onConflict } = input;
  const { oursState, tracks } = trackOurs(base, ours);

  let curState = oursState;
  let theirsState = base;
  const events: PlannedEvent[] = [];
  const conflicts: MergeConflict[] = [];
  const unresolved: MergeConflict[] = [];

  const emit = (type: string, payload: unknown, ts: number, seq: Seq) => {
    events.push({ type, payload });
    curState = applyEvent(curState, { seq, id: '', ts, type, payload, parent: 0, branchId: '' });
  };

  const mergeFields = (
    collection: string,
    id: string,
    patch: Record<string, unknown>,
    e: TrunkEvent,
    prevTheirsDoc: Record<string, unknown> | undefined,
    curDoc: Record<string, unknown>,
    track: OursDocTrack | undefined,
  ) => {
    const colRules = rules(collection);
    const resolvedPatch: Record<string, unknown> = {};
    let hasChanges = false;

    for (const [field, theirVal] of Object.entries(patch)) {
      if (field === 'id') continue;
      const oursTouch = track?.touchedFields.get(field);
      const curVal = curDoc[field];
      const rule = colRules?.[field];

      if (!oursTouch) {
        if (!deepEqual(curVal, theirVal)) {
          resolvedPatch[field] = theirVal;
          hasChanges = true;
        }
        continue;
      }

      if (rule !== 'sum' && deepEqual(curVal, theirVal)) {
        continue;
      }

      if (rule === 'or') {
        const val = Boolean(curVal) || Boolean(theirVal);
        conflicts.push({ collection, id, field, kind: 'field', resolution: 'or' });
        if (!deepEqual(curVal, val)) {
          resolvedPatch[field] = val;
          hasChanges = true;
        }
      } else if (rule === 'sum') {
        const prevVal = Number(prevTheirsDoc?.[field] ?? 0);
        const delta = Number(theirVal) - prevVal;
        const val = Number(curVal ?? 0) + delta;
        conflicts.push({ collection, id, field, kind: 'field', resolution: 'sum' });
        if (!Object.is(curVal, val)) {
          resolvedPatch[field] = val;
          hasChanges = true;
        }
      } else if (rule === 'last-write-wins' || onConflict === 'last-write-wins') {
        const theirsWins = isNewer({ ts: e.ts, seq: e.seq }, oursTouch);
        conflicts.push({
          collection,
          id,
          field,
          kind: 'field',
          resolution: theirsWins ? 'theirs' : 'ours',
        });
        if (theirsWins && !deepEqual(curVal, theirVal)) {
          resolvedPatch[field] = theirVal;
          hasChanges = true;
        }
      } else {
        const conflict: MergeConflict = {
          collection,
          id,
          field,
          kind: 'field',
          resolution: 'unresolved',
        };
        conflicts.push(conflict);
        unresolved.push(conflict);
      }
    }

    if (hasChanges) {
      emit(`${collection}/update`, { id, patch: resolvedPatch }, e.ts, e.seq);
    }
  };

  for (const e of theirs) {
    const parsed = splitType(e.type);
    if (!parsed) continue;
    const { collection, op } = parsed;
    const p = e.payload as { id: string; doc?: Record<string, unknown>; patch?: Record<string, unknown> };
    const id = p.id;

    const prevTheirsDoc = theirsState[collection]?.[id] as Record<string, unknown> | undefined;
    theirsState = applyEvent(theirsState, e);
    const nextTheirsDoc = theirsState[collection]?.[id] as Record<string, unknown> | undefined;

    const curDoc = curState[collection]?.[id] as Record<string, unknown> | undefined;
    const track = tracks.get(docKey(collection, id));

    if (op === 'remove') {
      if (!curDoc) continue;
      if (track?.latestWrite) {
        if (onConflict === 'error') {
          const conflict: MergeConflict = {
            collection,
            id,
            field: null,
            kind: 'remove-vs-update',
            resolution: 'unresolved',
          };
          conflicts.push(conflict);
          unresolved.push(conflict);
        } else {
          const theirsWins = isNewer({ ts: e.ts, seq: e.seq }, track.latestWrite);
          conflicts.push({
            collection,
            id,
            field: null,
            kind: 'remove-vs-update',
            resolution: theirsWins ? 'theirs' : 'ours',
          });
          if (theirsWins) {
            emit(`${collection}/remove`, { id }, e.ts, e.seq);
          }
        }
      } else {
        emit(`${collection}/remove`, { id }, e.ts, e.seq);
      }
    } else if (op === 'update' && p.patch) {
      if (!curDoc) {
        if (track?.removed) {
          if (onConflict === 'error') {
            const conflict: MergeConflict = {
              collection,
              id,
              field: null,
              kind: 'update-vs-remove',
              resolution: 'unresolved',
            };
            conflicts.push(conflict);
            unresolved.push(conflict);
          } else {
            const theirsWins = isNewer({ ts: e.ts, seq: e.seq }, track.removed);
            conflicts.push({
              collection,
              id,
              field: null,
              kind: 'update-vs-remove',
              resolution: theirsWins ? 'theirs' : 'ours',
            });
            if (theirsWins && nextTheirsDoc) {
              emit(`${collection}/insert`, { id, doc: nextTheirsDoc }, e.ts, e.seq);
              track.removed = null;
            }
          }
        }
        continue;
      }
      mergeFields(collection, id, p.patch, e, prevTheirsDoc, curDoc, track);
    } else if (op === 'insert' && p.doc) {
      if (!curDoc) {
        emit(`${collection}/insert`, { id, doc: nextTheirsDoc ?? p.doc }, e.ts, e.seq);
      } else {
        mergeFields(collection, id, p.doc, e, prevTheirsDoc, curDoc, track);
      }
    }
  }

  if (unresolved.length > 0) {
    throw new MergeConflictError(unresolved);
  }

  return { events, conflicts };
}
