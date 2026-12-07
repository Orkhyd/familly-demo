// Files the app creates (database, backups, uploads) are readable by its own user only.
process.umask(0o077);

import { openDb, seedStarterIdeas } from "./db.ts";
import { createApp } from "./app.ts";
import { scheduleDailyRound } from "./push.ts";
import { scheduleBackups } from "./backup.ts";

const db = openDb();
seedStarterIdeas(db);
const app = createApp(db);

const server = Bun.serve({
  hostname: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? 3000),
  maxRequestBodySize: 27 * 1024 * 1024, // one 25 MB file + its thumbnail
  routes: app.routes,
  fetch: app.fetch,
});

// Today's programme and upcoming birthdays, every morning at 9:00.
scheduleDailyRound(db, app.notifier);

// Nightly copy of the database, when a backup folder is configured.
if (process.env.BACKUP_DIR) scheduleBackups(db, process.env.BACKUP_DIR);

// Once a day: drop expired sessions, and empty the files trash.
setInterval(() => {
  db.query("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
  app.files.sweep();
}, 24 * 3600 * 1000);

console.log(`Family portal listening on ${server.url}`);
