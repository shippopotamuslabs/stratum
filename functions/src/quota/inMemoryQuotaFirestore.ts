import type { QuotaFirestore } from "./dailyMonthlyQuota";

export type InMemoryQuotaFirestoreState = {
  db: QuotaFirestore;
  docs: Map<string, Record<string, unknown>>;
  getTransactionCount: () => number;
  getLimitUsedOnQueries: () => Array<number | undefined>;
};

export function createInMemoryQuotaFirestore(
  initial: Record<string, Record<string, unknown>> = {},
): InMemoryQuotaFirestoreState {
  const docs = new Map<string, Record<string, unknown>>(
    Object.entries(initial).map(([k, v]) => [k, { ...v }]),
  );
  let transactionCount = 0;
  const limitUsedOnQueries: Array<number | undefined> = [];

  function buildQuery(
    collectionPath: string,
    field: string | null = null,
    allowedValues: unknown[] | null = null,
    limitCount: number | undefined = undefined,
  ) {
    return {
      collectionPath,
      field,
      allowedValues,
      limitCount,
      where(nextField: string, op: string, values: unknown[]) {
        if (op !== "in") {
          throw new Error(`Unsupported query operator in fake: ${op}`);
        }
        return buildQuery(collectionPath, nextField, values, limitCount);
      },
      limit(n: number) {
        return buildQuery(collectionPath, field, allowedValues, n);
      },
    };
  }

  const db = {
    doc(path: string) {
      return { path };
    },
    collection(collectionPath: string) {
      return buildQuery(collectionPath);
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      transactionCount += 1;
      const staged = new Map<string, Record<string, unknown>>();
      let wrote = false;
      const tx = {
        async get(target: {
          path?: string;
          collectionPath?: string;
          field?: string | null;
          allowedValues?: unknown[] | null;
          limitCount?: number;
        }) {
          if (wrote) {
            throw new Error("Firestore transaction violation: read attempted after write.");
          }
          if (target.collectionPath !== undefined) {
            limitUsedOnQueries.push(target.limitCount);
            const prefix = `${target.collectionPath}/`;
            const matched: Array<{ id: string; ref: { path: string }; data: () => Record<string, unknown> }> = [];
            for (const [docPath, docData] of docs.entries()) {
              if (!docPath.startsWith(prefix)) {
                continue;
              }
              const docId = docPath.slice(prefix.length);
              if (docId.includes("/")) {
                continue;
              }
              if (
                target.field &&
                target.allowedValues &&
                !target.allowedValues.includes(docData[target.field])
              ) {
                continue;
              }
              const snapshotData = staged.get(docPath) ?? docData;
              matched.push({
                id: docId,
                ref: { path: docPath },
                data: () => ({ ...snapshotData }),
              });
            }
            const limited =
              target.limitCount !== undefined ? matched.slice(0, target.limitCount) : matched;
            return { docs: limited };
          }
          const path = target.path!;
          const data = staged.get(path) ?? docs.get(path);
          return {
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined),
          };
        },
        set(ref: { path: string }, data: Record<string, unknown>) {
          wrote = true;
          const prev = staged.get(ref.path) ?? docs.get(ref.path) ?? {};
          staged.set(ref.path, { ...prev, ...data });
        },
        update(ref: { path: string }, data: Record<string, unknown>) {
          wrote = true;
          const prev = staged.get(ref.path) ?? docs.get(ref.path) ?? {};
          staged.set(ref.path, { ...prev, ...data });
        },
      };
      const result = await fn(tx);
      for (const [path, data] of staged.entries()) {
        docs.set(path, data);
      }
      return result;
    },
  } as unknown as QuotaFirestore;

  return {
    db,
    docs,
    getTransactionCount: () => transactionCount,
    getLimitUsedOnQueries: () => [...limitUsedOnQueries],
  };
}
