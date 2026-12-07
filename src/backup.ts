import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { localDate, localHour } from "./push.ts";

const FILE_RE = /^family-(\d{4}-\d{2}-\d{2})\.db$/;

/**
 * Writes a consistent copy of the database to dir/family-YYYY-MM-DD.db (safe while the app runs),
 * then prunes: the last 30 days, plus the first backup of each month for a year.
 * The copy is readable by the app's user only and holds no live sessions: restoring one signs
 * everybody out, and a leaked backup can't be used to take over a session.
 */
export function backupNow(db: Database, dir: string, today = localDate(new Date())): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `family-${today}.db`);
  const tmp = `${path}.tmp`;
  for (const p of [tmp, `${tmp}-journal`, `${tmp}-wal`, `${tmp}-shm`]) if (existsSync(p)) rmSync(p);
  db.query("VACUUM INTO ?").run(tmp); // VACUUM INTO refuses to overwrite
  chmodSync(tmp, 0o600);
  const copy = new Database(tmp);
  try {
    copy.run("DELETE FROM sessions");
    copy.run("VACUUM"); // so the deleted rows don't linger in free pages
  } finally {
    copy.close();
  }
  for (const p of [`${tmp}-journal`, `${tmp}-wal`, `${tmp}-shm`]) if (existsSync(p)) rmSync(p);
  renameSync(tmp, path);
  chmodSync(path, 0o600);

  const dates = readdirSync(dir)
    .map((f) => FILE_RE.exec(f)?.[1])
    .filter((d): d is string => !!d)
    .sort();
  const keep = new Set(dates.slice(-30));
  const firstOfMonth = new Map<string, string>();
  for (const d of dates) if (!firstOfMonth.has(d.slice(0, 7))) firstOfMonth.set(d.slice(0, 7), d);
  for (const d of [...firstOfMonth.values()].slice(-12)) keep.add(d);
  for (const d of dates) if (!keep.has(d)) rmSync(join(dir, `family-${d}.db`));
  return path;
}
/** Backs up once a day from 3:00, and right away when today's backup is missing. */
export function scheduleBackups(db: Database, dir: string) {
  let first = true;
  const tick = () => {
    const now = new Date();
    const today = localDate(now);
    const due = first || localHour(now) >= 3;
    first = false;
    if (!due || existsSync(join(dir, `family-${today}.db`))) return;
    try {
      console.log(`backup written to ${backupNow(db, dir, today)}`);
    } catch (err) {
      console.error("backup failed", err);
    }
  };
  tick();
  return setInterval(tick, 15 * 60 * 1000);
}
