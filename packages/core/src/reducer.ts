import type { CollectionState, State, TrunkEvent } from './types';

export const EMPTY_STATE: State = Object.freeze({});
const EMPTY_DOCS: CollectionState = Object.freeze({});

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export function splitType(type: string): { collection: string; op: string } | null {
  const i = type.lastIndexOf('/');
  if (i <= 0) return null;
  return { collection: type.slice(0, i), op: type.slice(i + 1) };
}

/**
 * Applies an event without changing the existing state. Unchanged data keeps
 * its references, and updates or removals for missing documents are ignored.
 */
export function applyEvent(state: State, event: TrunkEvent): State {
  const parsed = splitType(event.type);
  if (!parsed) return state;

  const { collection, op } = parsed;
  const docs = state[collection] ?? EMPTY_DOCS;
  const p = event.payload as { id: string; doc?: unknown; patch?: object };

  let next: CollectionState;
  switch (op) {
    case 'insert':
      next = { ...docs, [p.id]: p.doc };
      break;
    case 'update': {
      if (!has(docs, p.id)) return state;
      next = { ...docs, [p.id]: { ...(docs[p.id] as object), ...p.patch } };
      break;
    }
    case 'remove': {
      if (!has(docs, p.id)) return state;
      const { [p.id]: _removed, ...rest } = docs;
      next = rest;
      break;
    }
    default:
      return state;
  }
  return { ...state, [collection]: next };
}
