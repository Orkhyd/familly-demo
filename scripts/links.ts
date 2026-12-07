/**
 * Prints each member's personal login link (and the ICS feed URL).
 *
 *   BASE_URL=https://familly.example.fr bun run links
 *   bun run links --rotate maman@example.fr   # invalidate a leaked link and print the new one
 */
import { icsToken, openDb, randomToken } from "../src/db.ts";

const base = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const db = openDb();

const rotateIdx = process.argv.indexOf("--rotate");
if (rotateIdx !== -1) {
  const email = process.argv[rotateIdx + 1];
  const res = db.query("UPDATE users SET login_token = ? WHERE email = ?").run(randomToken(), email ?? "");
  if (!res.changes) throw new Error(`No member with email ${email}`);
  db.query("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)").run(email!);
}

const users = db.query<{ name: string; email: string; login_token: string }, []>(
  "SELECT name, email, login_token FROM users ORDER BY name",
).all();
for (const u of users) console.log(`${u.name.padEnd(16)} ${base}/l/${u.login_token}`);
console.log(`\nICS feed: ${base}/calendar.ics?token=${icsToken(db)}`);
