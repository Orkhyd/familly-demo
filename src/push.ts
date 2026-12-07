import type { Database } from "bun:sqlite";
import webpush from "web-push";
import type { Event, User } from "./db.ts";
import { isAllowedPushEndpoint } from "./security.ts";
import { birthdaysBetween, nextDay, occurrences, occurrenceTitle, TIME_ZONE } from "./calendar.ts";

/** What a member can be notified about; each one can be switched off in the "Moi" tab. */
export const NOTIFY_KINDS = ["events", "daily", "birthdays", "ideas", "wishlists", "files", "recipes"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export type NotifyPrefs = Record<NotifyKind, boolean>;

export type PushMessage = { title: string; body: string; url?: string; tag?: string };
export type PushSubscriptionRow = { endpoint: string; p256dh: string; auth: string };
/** Delivers one message to one subscription; returns false when the subscription is gone for good. */
export type PushSender = (sub: PushSubscriptionRow, msg: PushMessage) => Promise<boolean>;


export function parsePrefs(raw: string | null): NotifyPrefs {
  let saved: Record<string, unknown> = {};
  try {
    saved = raw ? JSON.parse(raw) : {};
  } catch {}
  return Object.fromEntries(NOTIFY_KINDS.map((k) => [k, saved[k] !== false])) as NotifyPrefs;
}

/** VAPID keys from the environment, or generated once and kept in the database. */
export function vapidKeys(db: Database): { publicKey: string; privateKey: string } {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  const row = db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'vapid'").get();
  if (row) return JSON.parse(row.value);
  const keys = webpush.generateVAPIDKeys();
  db.query("INSERT INTO settings (key, value) VALUES ('vapid', ?)").run(JSON.stringify(keys));
  return keys;
}

export function webPushSender(db: Database, subject: string): PushSender {
  const keys = vapidKeys(db);
  return async (sub, msg) => {
    // Never let a stored endpoint point the server at anything but a browser push service (SSRF).
    if (!isAllowedPushEndpoint(sub.endpoint)) return false;
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(msg), {
        vapidDetails: { subject, ...keys },
        TTL: 24 * 3600,
      });
      return true;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) return false;
      console.error("push failed", status ?? err);
      return true;
    }
  };
}

export function createNotifier(db: Database, send: PushSender) {
  const subsOf = db.query<PushSubscriptionRow, [number]>("SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?");
  const prefsOf = db.query<{ notify: string | null }, [number]>("SELECT notify FROM users WHERE id = ?");
  const allUsers = db.query<{ id: number }, []>("SELECT id FROM users");

  async function deliver(subs: PushSubscriptionRow[], msg: PushMessage) {
    const results = await Promise.allSettled(
      subs.map(async (sub) => {
        if (!(await send(sub, msg))) db.query("DELETE FROM push_subscriptions WHERE endpoint = ?").run(sub.endpoint);
      }),
    );
    return results.length;
  }

  /** Sends to every device of these members who haven't switched this kind off. Never throws. */
  function notify(userIds: number[], kind: NotifyKind, msg: PushMessage) {
    const ids = userIds.filter((id) => parsePrefs(prefsOf.get(id)?.notify ?? null)[kind]);
    return deliver(ids.flatMap((id) => subsOf.all(id)), msg);
  }

  /** Every device of one member, whatever their preferences (for the test button). */
  const toDevices = (userId: number, msg: PushMessage) => deliver(subsOf.all(userId), msg);

  /** Everyone but `exceptId`. */
  const others = (exceptId: number) => allUsers.all().map((u) => u.id).filter((id) => id !== exceptId);

  return { notify, toDevices, others };
}

export type Notifier = ReturnType<typeof createNotifier>;

// --- dates, in the family's time zone ------------------------------------

const dateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const timeFmt = new Intl.DateTimeFormat("fr-FR", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat("fr-FR", { timeZone: TIME_ZONE, weekday: "long", day: "numeric", month: "long" });
const hourFmt = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "2-digit", hourCycle: "h23" });

/** 'YYYY-MM-DD' of an instant, in the family's time zone. */
export const localDate = (d: Date) => dateFmt.format(d);
export const localHour = (d: Date) => Number(hourFmt.format(d));

/** "samedi 8 novembre" or "samedi 8 novembre à 19:00". */
export function eventWhen(e: Pick<Event, "start" | "all_day">): string {
  if (e.all_day) return dayFmt.format(new Date(`${e.start}T12:00:00Z`));
  const d = new Date(e.start);
  return `${dayFmt.format(d)} à ${timeFmt.format(d)}`;
}

// --- the daily round, sent once a day at 9:00 -----------------------------

/**
 * Today's programme (events and birthdays) and birthdays a week away.
 * `today` is a 'YYYY-MM-DD' in the family's time zone.
 */
export async function dailyRound(db: Database, notifier: Notifier, today: string) {
  const users = db.query<User, []>("SELECT id, name, email, color, birthday, avatar, is_admin, is_buyer FROM users").all();
  const tomorrow = nextDay(today);
  const all = db.query<Event, []>("SELECT * FROM events ORDER BY start").all();
  // Today's occurrences; timed ones only on the day they start.
  const events = all
    .flatMap((e) => occurrences(e, today, tomorrow).map((o) => ({ e, o })))
    .filter(({ e, o }) => e.all_day || localDate(new Date(o.start)) === today)
    .sort((a, b) => a.o.start.localeCompare(b.o.start));
  const birthdays = birthdaysBetween(users, today, tomorrow);

  for (const u of users) {
    const lines = [
      ...birthdays.filter((b) => b.user.id !== u.id).map((b) => `🎂 Anniversaire de ${b.user.name}${b.age ? ` (${b.age} ans)` : ""}`),
      ...events.map(({ e, o }) =>
        e.occasion
          ? occurrenceTitle(e, o.start).replace(/^(\S+) /, e.occasion === "wedding" ? "$1 Anniversaire de mariage : " : "$1 Anniversaire de ")
          : `📅 ${e.title}${e.all_day ? "" : ` à ${timeFmt.format(new Date(o.start))}`}${e.location ? ` · ${e.location}` : ""}`,
      ),
    ];
    const mine = birthdays.some((b) => b.user.id === u.id);
    if (mine) await notifier.notify([u.id], "daily", { title: `🎉 Joyeux anniversaire ${u.name} !`, body: lines.length ? lines.join("\n") : "Toute la famille t'embrasse.", url: "/", tag: "daily" });
    else if (lines.length) await notifier.notify([u.id], "daily", { title: "Aujourd'hui", body: lines.join("\n"), url: "/#calendar", tag: "daily" });
  }

  let inAWeek = today;
  for (let i = 0; i < 7; i++) inAWeek = nextDay(inAWeek);
  // Dates to remember a week away (grand-parents, weddings…), for everyone.
  for (const e of all.filter((x) => x.occasion)) {
    for (const o of occurrences(e, inAWeek, nextDay(inAWeek))) {
      await notifier.notify(users.map((u) => u.id), "birthdays", {
        title: `${occurrenceTitle(e, o.start)} dans une semaine`,
        body: e.occasion === "wedding" ? "Anniversaire de mariage : un petit mot ou un cadeau ?" : "Pense à souhaiter son anniversaire !",
        url: "/#calendar",
        tag: `date-${e.id}`,
      });
    }
  }
  for (const b of birthdaysBetween(users, inAWeek, nextDay(inAWeek))) {
    await notifier.notify(notifier.others(b.user.id), "birthdays", {
      title: `🎂 Anniversaire de ${b.user.name} dans une semaine`,
      body: "Un coup d'œil à sa liste d'envies ?",
      url: `/?wishlist=${b.user.id}#wishlists`,
      tag: `birthday-${b.user.id}`,
    });
  }
}

/** Runs the daily round once a day at 9:00 (or by noon, after a restart in the morning). */
export function scheduleDailyRound(db: Database, notifier: Notifier) {
  const tick = () => {
    const now = new Date();
    const today = localDate(now);
    const hour = localHour(now);
    if (hour < 9 || hour >= 12) return;
    const last = db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'daily_round'").get()?.value;
    if (last === today) return;
    db.query("INSERT INTO settings (key, value) VALUES ('daily_round', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(today);
    dailyRound(db, notifier, today).catch((err) => console.error("daily round failed", err));
  };
  tick();
  return setInterval(tick, 60 * 1000);
}
