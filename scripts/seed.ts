/**
 * Creates or updates family members (matched by email) and optionally imports events.
 *
 *   bun run seed [path/to/seed.json]     (default: data/seed.json)
 *
 * See seed.example.json for the format. Running it twice is safe: members are
 * upserted, and events are only inserted when no event with the same title and
 * start exists yet.
 */
import { join } from "node:path";
import { DATA_DIR, openDb, randomToken } from "../src/db.ts";
import { parseBirthday } from "../src/calendar.ts";

type Seed = {
  members: { name: string; email: string; google_email?: string; password?: string; color?: string; birthday?: string }[];
  events?: { title: string; start: string; end?: string; all_day?: boolean; location?: string; notes?: string; created_by?: string }[];
};

const path = process.argv[2] ?? join(DATA_DIR, "seed.json");
const seed: Seed = await Bun.file(path).json();
const db = openDb();

for (const m of seed.members) {
  if (m.birthday && !parseBirthday(m.birthday)) throw new Error(`Bad birthday for ${m.name}: use YYYY-MM-DD or MM-DD`);
  const hash = m.password ? await Bun.password.hash(m.password) : null;
  db.query(
    `INSERT INTO users (name, email, google_email, password_hash, color, birthday, login_token, avatar)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET
       name = excluded.name,
       google_email = excluded.google_email,
       color = excluded.color,
       birthday = excluded.birthday,
       password_hash = COALESCE(excluded.password_hash, users.password_hash)`,
  ).run(m.name, m.email, m.google_email ?? null, hash, m.color ?? "#6366f1", m.birthday ?? null, randomToken(), randomToken(9));
  console.log(`✓ ${m.name}`);
}

for (const e of seed.events ?? []) {
  const exists = db.query("SELECT 1 FROM events WHERE title = ? AND start = ?").get(e.title, e.start);
  if (exists) continue;
  const creator = e.created_by
    ? db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(e.created_by)?.id ?? null
    : null;
  const start = e.all_day ? e.start : new Date(e.start).toISOString();
  const end = e.end ? (e.all_day ? e.end : new Date(e.end).toISOString()) : null;
  db.query("INSERT INTO events (title, start, end, all_day, created_by, location, notes) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    e.title, start, end, e.all_day ? 1 : 0, creator, e.location ?? null, e.notes ?? null,
  );
  console.log(`✓ event: ${e.title}`);
}

console.log("\nDone. Run `bun run links` to print everyone's login link.");
