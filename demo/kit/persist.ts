import type { DemoHandler } from "./fetch-bridge.ts";
import type { DbStore } from "./store.ts";

export interface PersistableDb {
  query(sql: string): { get(): unknown };
  serialize(): Uint8Array;
}

export interface PersistedHandler extends DemoHandler {
  readonly enabled: boolean;
  disable(): void;
  enable(): void;
  flush(): boolean;
}

export interface PersistenceOptions {
  db: PersistableDb;
  store: DbStore;
}

export function withPersistence(
  handler: DemoHandler,
  { db, store }: PersistenceOptions,
): PersistedHandler {
  let enabled = true;
  const readTotal = (): number => {
    const row = db.query("SELECT total_changes() AS total").get() as { total: number } | null;
    return row?.total ?? 0;
  };
  let baseline = readTotal();

  const flush = (): boolean => {
    try {
      if (!store.save(db.serialize())) {
        return false;
      }
      baseline = readTotal();
      return true;
    } catch {
      return false;
    }
  };

  const syncIfChanged = (): void => {
    if (!enabled) {
      return;
    }
    try {
      if (readTotal() !== baseline) {
        flush();
      }
    } catch {
      return;
    }
  };

  const persisted = (async (req: Request): Promise<Response> => {
    try {
      return await handler(req);
    } finally {
      syncIfChanged();
    }
  }) as PersistedHandler;

  Object.defineProperties(persisted, {
    enabled: { get: () => enabled },
    disable: {
      value: () => {
        enabled = false;
      },
    },
    enable: {
      value: () => {
        enabled = true;
      },
    },
    flush: { value: flush },
  });
  return persisted;
}
