/**
 * Shared in-memory `SyncPlayFirestore` fake for entitlement tests.
 *
 * Transactions stage their writes in a scratch map and commit them to `docs` only
 * when the transaction body resolves, so aborted transactions leave no trace.
 */
import type {
  SyncPlayDocRef,
  SyncPlayFirestore,
  SyncPlayTransaction,
} from "./syncPlayEntitlement";

export function createInMemorySyncDb(
  initial: Record<string, Record<string, unknown>> = {},
): { db: SyncPlayFirestore; docs: Map<string, Record<string, unknown>> } {
  const docs = new Map<string, Record<string, unknown>>(
    Object.entries(initial).map(([k, v]) => [k, { ...v }]),
  );
  const db: SyncPlayFirestore = {
    doc(path: string): SyncPlayDocRef {
      return { path };
    },
    async runTransaction<T>(fn: (tx: SyncPlayTransaction) => Promise<T>): Promise<T> {
      const staged = new Map<string, Record<string, unknown>>();
      const tx: SyncPlayTransaction = {
        async get(ref: SyncPlayDocRef) {
          const data = staged.get(ref.path) ?? docs.get(ref.path);
          return {
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined),
          };
        },
        set(ref: SyncPlayDocRef, data: Record<string, unknown>) {
          staged.set(ref.path, { ...data });
        },
      };
      const result = await fn(tx);
      for (const [k, v] of staged.entries()) {
        docs.set(k, v);
      }
      return result;
    },
  };
  return { db, docs };
}
