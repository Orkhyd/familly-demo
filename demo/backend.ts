import type { Database } from "bun:sqlite";
import { createApp } from "../src/app.ts";
import { migrate, randomToken } from "../src/db.ts";
import { createRouter, type Routes } from "./router.ts";
import { DEMO_DEFAULT_EMAIL, seedDemo } from "./seed.ts";

const SESSION_MS = 400 * 24 * 3600 * 1000;
const JSON_HEADERS = { "Content-Type": "application/json" };

const refuse = (error: string) => new Response(JSON.stringify({ error }), { status: 403, headers: JSON_HEADERS });

export function prepareDemoDb(db: Database, passwordHash: string): void {
  migrate(db);
  db.exec("CREATE TABLE IF NOT EXISTS demo_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  if (db.query("SELECT 1 FROM users LIMIT 1").get()) return;
  seedDemo(db, passwordHash);
  const lea = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(DEMO_DEFAULT_EMAIL)!;
  const token = randomToken(32);
  db.query("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(token, lea.id, Date.now() + SESSION_MS);
  db.query("INSERT OR REPLACE INTO demo_state (key, value) VALUES ('session', ?)").run(token);
}

export function createDemoBackend(db: Database, filesDir = "/demo-files"): (req: Request) => Promise<Response> {
  const app = createApp(db, { push: async () => false, filesDir });
  const route = createRouter(app.routes as unknown as Routes, app.fetch);

  const readSession = () => db.query<{ value: string }, []>("SELECT value FROM demo_state WHERE key = 'session'").get()?.value ?? "";
  const writeSession = (token: string) => db.query("INSERT OR REPLACE INTO demo_state (key, value) VALUES ('session', ?)").run(token);
  const lastSessionRow = () => db.query<{ n: number }, []>("SELECT COALESCE(MAX(rowid), 0) AS n FROM sessions").get()!.n;
  const sessionAfter = (row: number) =>
    db.query<{ token: string }, [number]>("SELECT token FROM sessions WHERE rowid > ? ORDER BY rowid DESC LIMIT 1").get(row)?.token ?? "";

  return async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith("/api/push/")) return refuse("Les notifications ne sont pas disponibles dans la démo");
    const type = (req.headers.get("content-type") ?? "").toLowerCase();
    if (pathname === "/api/folder" || type.startsWith("multipart/")) return refuse("L'envoi de fichiers n'est pas disponible dans la démo");

    const session = readSession();
    const cookies = { get: (name: string) => (name === "session" && session ? session : undefined) };
    const before = lastSessionRow();
    const res = await route(req, cookies);
    if (pathname === "/api/login" && res.ok) writeSession(sessionAfter(before));
    if (pathname === "/api/logout") writeSession("");
    return res;
  };
}
