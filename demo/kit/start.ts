import { mountDemoBanner } from "./banner.ts";
import { type DemoHandler, type FetchTarget, installFetchBridge } from "./fetch-bridge.ts";
import { withPersistence } from "./persist.ts";
import { Database, type DatabaseOptions, initSqlite } from "./sqlite.ts";
import { createDbStore } from "./store.ts";

export interface StartDemoOptions {
  storageKey: string;
  wasmUrl: string;
  dbOptions?: DatabaseOptions;
  prepare: (db: Database) => void;
  createHandler: (db: Database) => DemoHandler;
  prefix?: string;
  getStorage?: () => Storage | null;
  target?: FetchTarget;
  doc?: Document;
  reload?: () => void;
}

export interface DemoRuntime {
  db: Database;
  reset: () => void;
}

export async function startDemo(options: StartDemoOptions): Promise<DemoRuntime> {
  await initSqlite({ wasmUrl: options.wasmUrl });
  const store = createDbStore(options.storageKey, options.getStorage);

  const open = (): Database => {
    const bytes = store.load();
    if (bytes) {
      let restored: Database | null = null;
      try {
        restored = Database.deserialize(bytes, options.dbOptions);
        options.prepare(restored);
        return restored;
      } catch {
        restored?.close();
        store.clear();
      }
    }
    const fresh = new Database(":memory:", options.dbOptions);
    options.prepare(fresh);
    return fresh;
  };

  const db = open();
  store.save(db.serialize());
  const handler = withPersistence(options.createHandler(db), { db, store });
  installFetchBridge(handler, { prefix: options.prefix, target: options.target });

  const reset = (): void => {
    handler.disable();
    store.clear();
    (options.reload ?? (() => globalThis.location.reload()))();
  };
  mountDemoBanner({ onReset: reset, doc: options.doc });
  return { db, reset };
}
