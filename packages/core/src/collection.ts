import type { Store } from './store';
import type { CollectionOptions } from './types';

/** A named group of documents managed by the store. */
export interface Collection<T extends { id: string }> {
  readonly name: string;
  readonly options: Readonly<CollectionOptions>;
  insert(doc: Omit<T, 'id'> & { id?: string }): string;
  update(id: string, patch: Partial<Omit<T, 'id'>>): void;
  remove(id: string): void;
  get(id: string): T | undefined;
  all(): T[];
  byId(): Readonly<Record<string, T>>;
}

const EMPTY: Readonly<Record<string, never>> = Object.freeze({});

export function createCollection<T extends { id: string }>(
  store: Store,
  name: string,
  options: CollectionOptions = {},
): Collection<T> {
  if (!name || name.includes('/')) {
    throw new Error(`trunkstate: invalid collection name "${name}" (must be non-empty and contain no "/")`);
  }

  const docs = () => (store.getState()[name] ?? EMPTY) as Readonly<Record<string, T>>;
  const exists = (id: string) => Object.prototype.hasOwnProperty.call(docs(), id);
  const assertExists = (id: string) => {
    if (!exists(id)) throw new Error(`trunkstate: ${name}/${id} does not exist`);
  };

  let lastDocs: unknown = null;
  let lastList: T[] = [];

  return {
    name,
    options,
    insert(doc) {
      const id = doc.id ?? store.newId();
      store.dispatch(`${name}/insert`, { id, doc: { ...doc, id } });
      return id;
    },
    update(id, patch) {
      assertExists(id);
      store.dispatch(`${name}/update`, { id, patch });
    },
    remove(id) {
      assertExists(id);
      store.dispatch(`${name}/remove`, { id });
    },
    get: (id) => (exists(id) ? docs()[id] : undefined),
    all() {
      const d = docs();
      if (d !== lastDocs) {
        lastDocs = d;
        lastList = Object.values(d);
      }
      return lastList;
    },
    byId: docs,
  };
}
