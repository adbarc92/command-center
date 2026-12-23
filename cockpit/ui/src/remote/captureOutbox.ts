// Only unsent plain-text captures can be persisted. Discard extra properties.
interface Draft {
  text: string;
  createdAtMs: number;
}
interface Entry extends Draft {
  id: number;
}
interface BackingStore {
  add(draft: Draft): Promise<number>;
  list(): Promise<Entry[]>;
  remove(id: number): Promise<void>;
}

const secretPatterns = [
  /#l0\b|bank account|routing number|social security|tax return|private vault/i,
  /\b(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|xox[baprs]-)[a-z0-9_-]{8,}/i,
  /(?:password|passwd|pwd|token|secret|api[_ -]?key|authorization)["']?\s*[:=]\s*\S/i,
  /\bbearer\s+\S+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i,
  /-----BEGIN [A-Z0-9 ]+-----/i,
  /(?<!\d)(?:\d{3}[- ]?\d{2}[- ]?\d{4}|\d{2}[- ]\d{7})(?!\d)/,
];

export function screenClientSideSecret(text: string) {
  const normalized = text.normalize('NFKC');
  return { blocked: secretPatterns.some((pattern) => pattern.test(normalized)) };
}

function validate({ text, createdAtMs }: Draft): Draft {
  if (screenClientSideSecret(text).blocked) throw new Error('L0Secret capture refused');
  if (!text.trim() || text.length > 4000 || !Number.isSafeInteger(createdAtMs)) {
    throw new Error('Invalid capture');
  }
  return { text, createdAtMs };
}

export function createMemoryBackingStore(): BackingStore {
  const drafts = new Map<number, Entry>();
  let nextId = 1;
  return {
    async add(draft) {
      const id = nextId++;
      drafts.set(id, { ...validate(draft), id });
      return id;
    },
    async list() {
      return Array.from(drafts.values(), (entry) => ({ ...entry }));
    },
    async remove(id) {
      drafts.delete(id);
    },
  };
}

export function createIndexedDbBackingStore(): BackingStore {
  const storeName = 'drafts';
  function open() {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('vantage-captures', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(storeName, { keyPath: 'id', autoIncrement: true });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function transact<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const request = operation(tx.objectStore(storeName));
        // Request success can still roll back, e.g. on quota exhaustion.
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error ?? new Error('Draft storage unavailable'));
      });
    } finally {
      db.close();
    }
  }

  return {
    async add(draft) {
      const record = validate(draft);
      return Number(await transact('readwrite', (store) => store.add(record)));
    },
    list: () => transact('readonly', (store) => store.getAll()),
    remove: (id) => transact('readwrite', (store) => store.delete(id)),
  };
}

export function createCaptureOutbox(backing: BackingStore) {
  let tail = Promise.resolve();

  async function drain(send: (entry: Entry) => Promise<void>) {
    let flushed = 0;
    for (const { id, text, createdAtMs } of await backing.list()) {
      // Re-screen drafts if the rules changed since they were written.
      if (screenClientSideSecret(text).blocked) {
        await backing.remove(id);
        continue;
      }
      try {
        await send({ id, text, createdAtMs });
      } catch {
        // Later captures must never overtake the failed draft.
        return { flushed, failed: 1 };
      }
      await backing.remove(id);
      flushed++;
    }
    return { flushed, failed: 0 };
  }

  return {
    async enqueue(draft: Draft) {
      return backing.add(validate(draft));
    },
    list: () => backing.list(),
    flush(send: (entry: Entry) => Promise<void>) {
      // Reconnection, manual retry and a second tab may all try to flush together.
      const result = tail.then(() =>
        typeof navigator !== 'undefined' && navigator.locks
          ? navigator.locks.request('vantage-captures', () => drain(send))
          : drain(send),
      );
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}
