import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SECTIONS } from "./shopping.ts";

export const DATA_DIR = process.env.DATA_DIR ?? join(import.meta.dir, "..", "data");

export function openDb(path = join(DATA_DIR, "family.db")): Database {
  if (path !== ":memory:") mkdirSync(DATA_DIR, { recursive: true });
  return migrate(new Database(path, { create: true, strict: true }));
}

export function migrate(db: Database): Database {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY,
      name          TEXT NOT NULL,
      email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT,
      color         TEXT NOT NULL DEFAULT '#6366f1',
      birthday      TEXT,             -- 'YYYY-MM-DD' or 'MM-DD'
      login_token   TEXT NOT NULL UNIQUE,
      google_email  TEXT COLLATE NOCASE, -- when their Google account differs from email
      notify        TEXT,
      avatar        TEXT,              -- seed of the drawn face, see src/avatar.ts
      is_admin      INTEGER NOT NULL DEFAULT 0,
      is_buyer      INTEGER NOT NULL DEFAULT 0  -- "acheteur": does the shopping
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id         INTEGER PRIMARY KEY,
      title      TEXT NOT NULL,
      start      TEXT NOT NULL,       -- UTC ISO for timed events, 'YYYY-MM-DD' for all-day
      end        TEXT,                -- exclusive end, same format as start
      all_day    INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      location   TEXT,
      notes      TEXT,
      repeat       TEXT,              -- 'weekly', 'monthly', 'yearly' or NULL
      repeat_until TEXT,              -- last possible date 'YYYY-MM-DD', inclusive
      occasion     TEXT,              -- yearly dates to remember: 'birthday' or 'wedding' (shows the age)
      year_unknown INTEGER NOT NULL DEFAULT 0, -- a date to remember whose year isn't known: no age shown
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS wishlist_items (
      id         INTEGER PRIMARY KEY,
      owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title      TEXT NOT NULL,
      url        TEXT,
      price      TEXT,
      note       TEXT,
      priority   INTEGER NOT NULL DEFAULT 2, -- 1 = nice to have, 3 = dream
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS claims (
      item_id    INTEGER PRIMARY KEY REFERENCES wishlist_items(id) ON DELETE CASCADE,
      claimer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status     TEXT NOT NULL CHECK (status IN ('claimed', 'purchased'))
    );
    CREATE TABLE IF NOT EXISTS ideas (
      id         INTEGER PRIMARY KEY,
      title      TEXT NOT NULL,
      category   TEXT NOT NULL DEFAULT 'autre',
      duration   TEXT,                -- 'soiree', 'journee', 'weekend' or NULL (a couple of hours)
      location   TEXT,
      url        TEXT,
      note       TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      -- The calendar event it was planned as; back in the box when that event is deleted.
      event_id   INTEGER REFERENCES events(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS idea_votes (
      idea_id INTEGER NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (idea_id, user_id)
    );
    -- Date poll on an idea: the proposed dates, and who can make it.
    CREATE TABLE IF NOT EXISTS idea_dates (
      id      INTEGER PRIMARY KEY,
      idea_id INTEGER NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
      date    TEXT NOT NULL,          -- 'YYYY-MM-DD'
      time    TEXT,                   -- 'HH:MM', local time, or NULL
      UNIQUE (idea_id, date, time)
    );
    CREATE TABLE IF NOT EXISTS idea_date_answers (
      date_id INTEGER NOT NULL REFERENCES idea_dates(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      answer  TEXT NOT NULL CHECK (answer IN ('yes', 'maybe', 'no')),
      PRIMARY KEY (date_id, user_id)
    );
    -- Folders: files attached to an idea or an event (an idea planned as an event shares its folder).
    CREATE TABLE IF NOT EXISTS files (
      id          INTEGER PRIMARY KEY,
      token       TEXT NOT NULL UNIQUE,   -- name on disk, see src/files.ts
      idea_id     INTEGER REFERENCES ideas(id) ON DELETE SET NULL,
      event_id    INTEGER REFERENCES events(id) ON DELETE SET NULL,
      queue_id    INTEGER REFERENCES recipe_queue(id) ON DELETE SET NULL, -- source of a recipe waiting for processing
      recipe_id   INTEGER REFERENCES recipes(id) ON DELETE SET NULL,      -- picture of a recipe
      role        TEXT,                                                   -- for recipe pictures: 'hero' (banner) or 'gallery'
      name        TEXT NOT NULL,
      mime        TEXT NOT NULL,
      size        INTEGER NOT NULL,
      width       INTEGER,
      height      INTEGER,
      has_thumb   INTEGER NOT NULL DEFAULT 0,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS files_idea ON files(idea_id);
    CREATE INDEX IF NOT EXISTS files_event ON files(event_id);
    -- Recipes sent through the site, waiting for /recette (Claude Code) to turn them into recipes.
    CREATE TABLE IF NOT EXISTS recipe_queue (
      id            INTEGER PRIMARY KEY,
      title         TEXT,
      text          TEXT,                -- pasted recipe text, if any
      note          TEXT,                -- for the processing: "c'est la version de Mamie"
      submitted_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'rejected')),
      reject_reason TEXT,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS recipes (
      id           INTEGER PRIMARY KEY,
      title        TEXT NOT NULL,
      data         TEXT NOT NULL,        -- the Recipe JSON, see src/recipes.ts
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      submitted_at TEXT,
      created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS recipe_cooks (
      id         INTEGER PRIMARY KEY,
      recipe_id  INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
      user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      cooked_on  TEXT NOT NULL,          -- 'YYYY-MM-DD'
      rating     INTEGER CHECK (rating BETWEEN 1 AND 5),
      notes      TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    -- Handwritten notes slipped between two lines of a recipe.
    CREATE TABLE IF NOT EXISTS recipe_comments (
      id          INTEGER PRIMARY KEY,
      recipe_id   INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
      user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      section     TEXT NOT NULL CHECK (section IN ('ingredients', 'steps')),
      after_index INTEGER NOT NULL,      -- -1: before the first line
      text        TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    -- Shopping: the catalogue (asked for once, found again by search), the current list, route plans.
    CREATE TABLE IF NOT EXISTS grocery_items (
      id          INTEGER PRIMARY KEY,
      name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
      section     TEXT NOT NULL,          -- shop_sections.key
      default_qty REAL NOT NULL DEFAULT 1,
      unit        TEXT,                   -- "kg", "paquet", "bouteille"… or NULL for a count
      created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      times_asked INTEGER NOT NULL DEFAULT 0,
      last_asked_at TEXT                  -- last time it was put on the list
    );
    CREATE TABLE IF NOT EXISTS shopping_list (
      id         INTEGER PRIMARY KEY,
      item_id    INTEGER NOT NULL REFERENCES grocery_items(id) ON DELETE CASCADE,
      qty        REAL NOT NULL DEFAULT 1,
      note       TEXT,
      added_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      added_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      checked_by INTEGER REFERENCES users(id) ON DELETE SET NULL, -- in the cart
      checked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS shop_routes (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      sections   TEXT NOT NULL,           -- JSON array of sections, in walking order
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS shop_sections (
      key      TEXT PRIMARY KEY,            -- what grocery_items.section and routes point to
      emoji    TEXT NOT NULL,
      name     TEXT NOT NULL,
      position INTEGER NOT NULL             -- the usual order, also for routes that don't say
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint   TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // Migrations for databases created by an earlier version.
  const userCols = db.query<{ name: string }, []>("PRAGMA table_info(users)").all().map((c) => c.name);
  if (!userCols.includes("google_email")) db.exec("ALTER TABLE users ADD COLUMN google_email TEXT COLLATE NOCASE");
  // Notification preferences as JSON, e.g. {"wishlists": false}; anything not set is on.
  if (!userCols.includes("notify")) db.exec("ALTER TABLE users ADD COLUMN notify TEXT");
  if (!userCols.includes("avatar")) db.exec("ALTER TABLE users ADD COLUMN avatar TEXT");
  const fileCols = db.query<{ name: string }, []>("PRAGMA table_info(files)").all().map((c) => c.name);
  if (!fileCols.includes("queue_id")) db.exec("ALTER TABLE files ADD COLUMN queue_id INTEGER REFERENCES recipe_queue(id) ON DELETE SET NULL");
  if (!fileCols.includes("recipe_id")) db.exec("ALTER TABLE files ADD COLUMN recipe_id INTEGER REFERENCES recipes(id) ON DELETE SET NULL");
  if (!fileCols.includes("role")) db.exec("ALTER TABLE files ADD COLUMN role TEXT");
  if (!userCols.includes("is_admin")) db.exec("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0");
  if (!userCols.includes("is_buyer")) db.exec("ALTER TABLE users ADD COLUMN is_buyer INTEGER NOT NULL DEFAULT 0");
  const eventCols = db.query<{ name: string }, []>("PRAGMA table_info(events)").all().map((c) => c.name);
  if (!eventCols.includes("location")) db.exec("ALTER TABLE events ADD COLUMN location TEXT");
  for (const col of ["repeat", "repeat_until", "occasion"]) {
    if (!eventCols.includes(col)) db.exec(`ALTER TABLE events ADD COLUMN ${col} TEXT`);
  }
  const groceryCols = db.query<{ name: string }, []>("PRAGMA table_info(grocery_items)").all().map((c) => c.name);
  if (!groceryCols.includes("last_asked_at")) {
    db.exec("ALTER TABLE grocery_items ADD COLUMN last_asked_at TEXT");
    db.exec("UPDATE grocery_items SET last_asked_at = (SELECT MAX(added_at) FROM shopping_list WHERE item_id = grocery_items.id)");
  }
  if (!eventCols.includes("year_unknown")) db.exec("ALTER TABLE events ADD COLUMN year_unknown INTEGER NOT NULL DEFAULT 0");
  // Shop sections, once: there is always at least one afterwards, the editor won't save an empty list.
  if (!db.query("SELECT 1 FROM shop_sections LIMIT 1").get()) {
    const insert = db.query("INSERT INTO shop_sections (key, emoji, name, position) VALUES (?, ?, ?, ?)");
    db.transaction(() => DEFAULT_SECTIONS.forEach(([key, emoji, name], i) => insert.run(key, emoji, name, i)))();
  }
  // Everyone starts with a random face, which they can redraw in the "Moi" tab.
  for (const { id } of db.query<{ id: number }, []>("SELECT id FROM users WHERE avatar IS NULL").all()) {
    db.query("UPDATE users SET avatar = ? WHERE id = ?").run(randomToken(9), id);
  }
  return db;
}

/** A few ideas so the box isn't empty the first time it's opened (only once, even if they get deleted). */
const STARTER_IDEAS: [title: string, category: string, duration: string | null, note: string | null][] = [
  ["Pique-nique au bord d'un lac", "nature", "journee", "Chacun apporte un plat, et on n'oublie pas le Mölkky."],
  ["Soirée jeux de société", "maison", "soiree", null],
  ["Resto d'un pays qu'on ne connaît pas", "resto", "soiree", "Coréen, éthiopien, géorgien… on tire au sort ?"],
  ["Week-end dans une ville qu'aucun de nous ne connaît", "voyage", "weekend", null],
  ["Rando avec goûter au sommet", "nature", "journee", null],
  ["Atelier poterie ou cours de cuisine ensemble", "sortie", null, null],
  ["Trier les vieilles photos et faire un album de famille", "maison", "soiree", null],
  ["Un concert ou un spectacle", "sortie", "soiree", null],
];

export function seedStarterIdeas(db: Database) {
  if (db.query("SELECT 1 FROM settings WHERE key = 'ideas_seeded'").get()) return;
  const insert = db.query("INSERT INTO ideas (title, category, duration, note) VALUES (?, ?, ?, ?)");
  db.transaction(() => {
    for (const idea of STARTER_IDEAS) insert.run(...idea);
    db.query("INSERT INTO settings (key, value) VALUES ('ideas_seeded', '1')").run();
  })();
}

export function randomToken(bytes = 24): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

/** Secret token protecting the public ICS feed, generated on first use. */
export function icsToken(db: Database): string {
  const row = db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'ics_token'").get();
  if (row) return row.value;
  const token = randomToken();
  db.query("INSERT INTO settings (key, value) VALUES ('ics_token', ?)").run(token);
  return token;
}

export type User = {
  id: number;
  name: string;
  email: string;
  color: string;
  birthday: string | null;
  avatar: string | null;
  is_admin: number;
  is_buyer: number;
};

export type Event = {
  id: number;
  title: string;
  start: string;
  end: string | null;
  all_day: number;
  created_by: number | null;
  location: string | null;
  notes: string | null;
  repeat: "weekly" | "monthly" | "yearly" | null;
  repeat_until: string | null;
  occasion: "birthday" | "wedding" | null;
  year_unknown: number;
  updated_at: string;
};
