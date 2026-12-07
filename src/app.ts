import type { Database } from "bun:sqlite";
import type { BunRequest } from "bun";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import QRCode from "qrcode";
import { DATA_DIR, icsToken, randomToken, type Event, type User } from "./db.ts";
import { birthdaysBetween, buildIcs, nextDay, occurrences, occurrenceTitle } from "./calendar.ts";
import { AVATAR_SEED_RE, avatarSvg } from "./avatar.ts";
import { createFileStore, FileTypeError, INLINE_TYPES, MAX_FILE_BYTES, type FileRow } from "./files.ts";
import { clientIp, contentTypeViolation, createRateLimiter, csrfViolation, isAllowedPushEndpoint, safeEqual, withSecurityHeaders } from "./security.ts";
import { parseRecipe, RecipeError } from "./recipes.ts";
import { normalizeRoute, parseQty, parseRoute, parseSectionEdits, type ShopSection } from "./shopping.ts";
import { createNotifier, eventWhen, NOTIFY_KINDS, parsePrefs, vapidKeys, webPushSender, type PushSender } from "./push.ts";

const PUBLIC_DIR = join(import.meta.dir, "..", "public");
const NODE_MODULES = join(import.meta.dir, "..", "node_modules");
const SESSION_DAYS = 400; // browsers cap cookie lifetime at 400 days
const SESSION_MS = SESSION_DAYS * 24 * 3600 * 1000;
const CALENDAR_NAME = process.env.CALENDAR_NAME ?? "Familly";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_PASSWORD = 12;
const MAX_EVENT_RANGE_DAYS = 366;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

/** The part of Bun's Server the routes use (the client's address, for rate limits). */
type Server = { requestIP(req: Request): { address: string } | null };

type AppOptions = {
  /** How push messages are delivered (replaced in tests). */
  push?: PushSender;
  /** New wishlist items (and folder files) are announced in one message, this long after the last one is added. */
  wishlistDelayMs?: number;
  /** Where folder files are stored (default: DATA_DIR/files). */
  filesDir?: string;
  /** Bearer token for /recette's processing API (default: RECIPES_TOKEN; unset disables it). */
  recipesToken?: string;
};

export function createApp(db: Database, options: AppOptions = {}) {
  // Google sign-in is optional: it is enabled when both variables are set.
  const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
  const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
  const USER_COLS = "id, name, email, color, birthday, avatar, is_admin, is_buyer";

  const q = {
    userById: db.query<User, [number]>(`SELECT ${USER_COLS} FROM users WHERE id = ?`),
    users: db.query<User, []>(`SELECT ${USER_COLS} FROM users ORDER BY name`),
    userByEmail: db.query<User & { password_hash: string | null }, [string]>(
      `SELECT ${USER_COLS}, password_hash FROM users WHERE email = ?`,
    ),
    userByLoginToken: db.query<{ id: number }, [string]>("SELECT id FROM users WHERE login_token = ?"),
    userByGoogleEmail: db.query<{ id: number }, [string, string]>(
      "SELECT id FROM users WHERE google_email = ? OR (google_email IS NULL AND email = ?)",
    ),
    loginToken: db.query<{ login_token: string }, [number]>("SELECT login_token FROM users WHERE id = ?"),
    googleEmail: db.query<{ google_email: string | null }, [number]>("SELECT google_email FROM users WHERE id = ?"),
    notify: db.query<{ notify: string | null }, [number]>("SELECT notify FROM users WHERE id = ?"),
    // Another member already signs in with this Google address (as their email or their linked account).
    googleEmailTaken: db.query<{ id: number }, [string, string, number]>(
      "SELECT id FROM users WHERE (google_email = ? OR email = ?) AND id != ?",
    ),
    session: db.query<{ user_id: number; expires_at: number }, [string]>(
      "SELECT user_id, expires_at FROM sessions WHERE token = ?",
    ),
    events: db.query<Event, []>("SELECT * FROM events ORDER BY start"),
    event: db.query<Event, [number]>("SELECT * FROM events WHERE id = ?"),
    item: db.query<{ id: number; owner_id: number }, [number]>("SELECT id, owner_id FROM wishlist_items WHERE id = ?"),
    idea: db.query<{ id: number; title: string; created_by: number | null }, [number]>("SELECT id, title, created_by FROM ideas WHERE id = ?"),
  };

  const notifier = createNotifier(db, options.push ?? webPushSender(db, process.env.BASE_URL || "https://familly.local"));
  const WISHLIST_DELAY = options.wishlistDelayMs ?? 10 * 60 * 1000;
  const pendingWishlists = new Map<number, { count: number; timer: Timer }>();

  /** Someone filling their list gets one "new wishes" message, not one per item. */
  function announceWishlistItem(owner: User) {
    const pending = pendingWishlists.get(owner.id);
    if (pending) clearTimeout(pending.timer);
    const count = (pending?.count ?? 0) + 1;
    const timer = setTimeout(() => {
      pendingWishlists.delete(owner.id);
      notifier.notify(notifier.others(owner.id), "wishlists", {
        title: "🎁 Nouvelles envies",
        body: `${owner.name} a ajouté ${count > 1 ? `${count} envies` : "une envie"} à sa liste`,
        url: `/?wishlist=${owner.id}#wishlists`,
        tag: `wishlist-${owner.id}`,
      });
    }, WISHLIST_DELAY);
    pendingWishlists.set(owner.id, { count, timer });
  }

  // --- folders -----------------------------------------------------------

  const files = createFileStore(db, options.filesDir ?? process.env.FILES_DIR ?? join(DATA_DIR, "files"));
  const pendingFiles = new Map<string, { photos: number; others: number; timer: Timer }>();
  const isPhoto = (mime: string) => mime.startsWith("image/");

  /** The folder of an idea or an event; an idea planned as an event shares one folder with it. */
  function folderOf(params: URLSearchParams): { title: string; idea_id: number | null; event_id: number | null; queue_id?: number } {
    const queueId = params.get("queue");
    if (queueId) {
      const item = db.query<{ id: number; title: string | null }, [number]>("SELECT id, title FROM recipe_queue WHERE id = ?").get(Number(queueId));
      if (!item) throw new HttpError(404, "Recette introuvable");
      return { title: item.title ?? "Recette à traiter", idea_id: null, event_id: null, queue_id: item.id };
    }
    const ideaId = params.get("idea");
    const eventId = params.get("event");
    if (ideaId) {
      const idea = db.query<{ id: number; title: string; event_id: number | null }, [number]>("SELECT id, title, event_id FROM ideas WHERE id = ?").get(Number(ideaId));
      if (!idea) throw new HttpError(404, "Idée introuvable");
      return { title: idea.title, idea_id: idea.id, event_id: idea.event_id };
    }
    if (eventId) {
      const event = q.event.get(Number(eventId));
      if (!event) throw new HttpError(404, "Événement introuvable");
      const idea = db.query<{ id: number }, [number]>("SELECT id FROM ideas WHERE event_id = ?").get(event.id);
      return { title: event.title, idea_id: idea?.id ?? null, event_id: event.id };
    }
    throw new HttpError(400, "Dossier inconnu");
  }

  const folderFiles = (f: { idea_id: number | null; event_id: number | null; queue_id?: number }) =>
    f.queue_id
      ? db.query<FileRow, [number]>("SELECT * FROM files WHERE queue_id = ? ORDER BY created_at, id").all(f.queue_id)
      : db
          .query<FileRow, [number, number]>("SELECT * FROM files WHERE idea_id = ? OR event_id = ? ORDER BY created_at, id")
          .all(f.idea_id ?? -1, f.event_id ?? -1);

  const publicFile = ({ token, ...f }: FileRow) => f;

  /** A waiting recipe and its files are only for whoever sent it (and admins) until published. */
  function canSeeQueue(queueId: number, me: User) {
    const item = db.query<{ submitted_by: number | null }, [number]>("SELECT submitted_by FROM recipe_queue WHERE id = ?").get(queueId);
    if (!item) throw new HttpError(404, "Recette introuvable");
    if (item.submitted_by !== me.id && !me.is_admin) throw new HttpError(403, "Ce n'est pas ton envoi");
  }

  function visibleFile(id: number, me: User): FileRow {
    const f = db.query<FileRow, [number]>("SELECT * FROM files WHERE id = ?").get(id);
    if (!f) throw new HttpError(404, "Fichier introuvable");
    if (f.queue_id !== null) {
      const item = db.query<{ submitted_by: number | null }, [number]>("SELECT submitted_by FROM recipe_queue WHERE id = ?").get(f.queue_id);
      if (f.uploaded_by !== me.id && item?.submitted_by !== me.id && !me.is_admin) throw new HttpError(404, "Fichier introuvable");
    }
    return f;
  }

  /** One message per folder for a batch of uploads. */
  function announceFiles(me: User, folder: { title: string; idea_id: number | null; event_id: number | null }, photo: boolean) {
    const key = `${me.id}-${folder.idea_id}-${folder.event_id}`;
    const pending = pendingFiles.get(key);
    if (pending) clearTimeout(pending.timer);
    const counts = { photos: (pending?.photos ?? 0) + (photo ? 1 : 0), others: (pending?.others ?? 0) + (photo ? 0 : 1) };
    const timer = setTimeout(() => {
      pendingFiles.delete(key);
      const what = [
        counts.photos && `${counts.photos} photo${counts.photos > 1 ? "s" : ""}`,
        counts.others && `${counts.others} fichier${counts.others > 1 ? "s" : ""}`,
      ].filter(Boolean).join(" et ");
      notifier.notify(notifier.others(me.id), "files", {
        title: `${counts.photos ? "📸" : "📎"} ${me.name} a ajouté ${what}`,
        body: `Dans « ${folder.title} »`,
        url: folder.idea_id ? "/#ideas" : "/#calendar",
        tag: `files-${key}`,
      });
    }, WISHLIST_DELAY);
    pendingFiles.set(key, { ...counts, timer });
  }

  /** File counts and a cover photo for each idea's folder. */
  function folderSummaries() {
    const rows = db
      .query<{ idea_id: number; id: number; mime: string; has_thumb: number }, []>(
        `SELECT i.id AS idea_id, f.id, f.mime, f.has_thumb FROM ideas i
         JOIN files f ON f.idea_id = i.id OR (i.event_id IS NOT NULL AND f.event_id = i.event_id)
         ORDER BY f.created_at, f.id`,
      )
      .all();
    const out = new Map<number, { photos: number; others: number; cover: number | null }>();
    for (const r of rows) {
      const s = out.get(r.idea_id) ?? { photos: 0, others: 0, cover: null };
      if (isPhoto(r.mime)) {
        s.photos++;
        if (s.cover === null && r.has_thumb) s.cover = r.id;
      } else s.others++;
      out.set(r.idea_id, s);
    }
    return out;
  }

  // --- recipes -----------------------------------------------------------

  const RECIPES_TOKEN = options.recipesToken ?? process.env.RECIPES_TOKEN ?? "";

  /** The processing API is for /recette only: a bearer token, compared in constant time. */
  function processing<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R) => {
      const given = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      if (!RECIPES_TOKEN || !safeEqual(given, RECIPES_TOKEN)) return json({ error: "Jeton invalide" }, 401);
      try {
        return await handler(req);
      } catch (err) {
        if (err instanceof HttpError) return json({ error: err.message }, err.status);
        if (err instanceof FileTypeError) return json({ error: err.message }, 400);
        console.error(err);
        return json({ error: "Erreur serveur" }, 500);
      }
    };
  }

  type QueueRow = { id: number; title: string | null; text: string | null; note: string | null; submitted_by: number | null; status: string; reject_reason: string | null; created_at: string };
  const queueItem = (id: number) => db.query<QueueRow, [number]>("SELECT * FROM recipe_queue WHERE id = ?").get(id);
  const recipeImages = (recipeId: number) =>
    db.query<FileRow, [number]>("SELECT * FROM files WHERE recipe_id = ? AND (role IS NULL OR role != 'source') ORDER BY role = 'hero' DESC, id").all(recipeId).map(publicFile);
  const recipeSources = (recipeId: number) =>
    db.query<FileRow, [number]>("SELECT * FROM files WHERE recipe_id = ? AND role = 'source' ORDER BY id").all(recipeId).map(publicFile);
  const recipeRow = (id: number) =>
    db.query<{ id: number; data: string; created_by: number | null }, [number]>("SELECT id, data, created_by FROM recipes WHERE id = ?").get(id);
  const queueWithFiles = (row: QueueRow) => ({ ...row, files: folderFiles({ idea_id: null, event_id: null, queue_id: row.id }).map(publicFile) });

  /** The list: enough to show the cards and search by ingredient without loading every recipe. */
  function recipeSummaries() {
    const heroes = new Map(
      db.query<{ recipe_id: number; id: number }, []>("SELECT recipe_id, MIN(id) AS id FROM files WHERE recipe_id IS NOT NULL AND role = 'hero' GROUP BY recipe_id").all()
        .map((h) => [h.recipe_id, h.id]),
    );
    const cooks = new Map<number, { count: number; last: string | null; rating: number | null }>();
    for (const c of db.query<{ recipe_id: number; n: number; last: string; avg: number | null }, []>(
      "SELECT recipe_id, COUNT(*) AS n, MAX(cooked_on) AS last, AVG(rating) AS avg FROM recipe_cooks GROUP BY recipe_id",
    ).all()) {
      cooks.set(c.recipe_id, { count: c.n, last: c.last, rating: c.avg === null ? null : Math.round(c.avg * 10) / 10 });
    }
    return db
      .query<{ id: number; title: string; data: string; created_by: number | null; created_at: string }, []>(
        "SELECT id, title, data, created_by, created_at FROM recipes ORDER BY title COLLATE NOCASE",
      )
      .all()
      .map(({ data, ...r }) => {
        const d = JSON.parse(data) as ReturnType<typeof parseRecipe>;
        return {
          ...r,
          category: d.category ?? "autres",
          tags: d.tags,
          servings: d.servings,
          minutes: (d.prep_minutes ?? 0) + (d.cook_minutes ?? 0) || null,
          ingredients: [...new Set(d.ingredient_groups.flatMap((g) => g.items.map((i) => i.name)))],
          cooks: cooks.get(r.id) ?? { count: 0, last: null, rating: null },
          hero: heroes.get(r.id) ?? null,
        };
      });
  }

  // --- shopping ----------------------------------------------------------

  type GroceryItem = { id: number; name: string; section: string; default_qty: number; unit: string | null; created_by: number | null; times_asked: number; last_asked_at: string | null };
  const groceryItem = (id: number) => db.query<GroceryItem, [number]>("SELECT * FROM grocery_items WHERE id = ?").get(id);
  const needBuyer = (me: User) => {
    if (!me.is_buyer) throw new HttpError(403, "Réservé aux acheteurs");
  };
  const shoppingList = () =>
    db
      .query(
        `SELECT l.id, l.item_id, l.qty, l.note, l.added_by, l.added_at, l.checked_by, l.checked_at,
                i.name, i.section, i.unit
         FROM shopping_list l JOIN grocery_items i ON i.id = l.item_id
         ORDER BY i.name COLLATE NOCASE`,
      )
      .all();
  const shopSections = () => db.query<ShopSection, []>("SELECT * FROM shop_sections ORDER BY position").all();
  const sectionKeys = () => shopSections().map((s) => s.key);
  // Saved routes follow section edits: removed sections drop out, new ones go at the end.
  const shopRoutes = () => {
    const keys = sectionKeys();
    return db
      .query<{ id: number; name: string; sections: string; created_by: number | null; updated_at: string }, []>(
        "SELECT * FROM shop_routes ORDER BY name COLLATE NOCASE",
      )
      .all()
      .map((r) => ({ ...r, sections: normalizeRoute(JSON.parse(r.sections), keys) }));
  };
  const needSectionEditor = (me: User) => {
    if (!me.is_buyer && !me.is_admin) throw new HttpError(403, "Réservé aux acheteurs et aux admins");
  };

  function parseItemFields(b: Record<string, unknown>) {
    const name = str(b.name, 80);
    if (!name) throw new HttpError(400, "Le nom de l'article est obligatoire");
    if (typeof b.section !== "string" || !sectionKeys().includes(b.section)) throw new HttpError(400, "Choisis le type de produit");
    let qty;
    try {
      qty = parseQty(b.default_qty);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    return { name, section: b.section, default_qty: qty, unit: str(b.unit, 20) };
  }

  // --- sessions ----------------------------------------------------------

  function createSession(userId: number): string {
    const token = randomToken(32);
    db.query("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(token, userId, Date.now() + SESSION_MS);
    return token;
  }

  /** Cookies are Secure whenever the public URL is HTTPS (BASE_URL), or the request came over HTTPS. */
  const isHttps = (req: Request) =>
    (process.env.BASE_URL ?? "").startsWith("https://") || req.headers.get("x-forwarded-proto") === "https" || new URL(req.url).protocol === "https:";

  function sessionCookie(req: Request, token: string, maxAge = SESSION_DAYS * 24 * 3600) {
    const secure = isHttps(req);
    return `session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  function currentUser(req: BunRequest): User | null {
    const token = req.cookies.get("session");
    if (!token) return null;
    const s = q.session.get(token);
    if (!s) return null;
    if (s.expires_at < Date.now()) {
      db.query("DELETE FROM sessions WHERE token = ?").run(token);
      return null;
    }
    // Sliding expiry: someone who opens the portal now and then is never logged out.
    if (s.expires_at - Date.now() < SESSION_MS / 2) {
      db.query("UPDATE sessions SET expires_at = ? WHERE token = ?").run(Date.now() + SESSION_MS, token);
    }
    return q.userById.get(s.user_id);
  }

  /** Wraps an API handler: requires a logged-in user and turns HttpErrors into JSON. */
  function api<R extends BunRequest>(handler: (req: R, me: User) => Response | Promise<Response>) {
    return async (req: R) => {
      try {
        const me = currentUser(req);
        if (!me) throw new HttpError(401, "Non connecté");
        return await handler(req, me);
      } catch (err) {
        if (err instanceof HttpError) return json({ error: err.message }, err.status);
        if (err instanceof FileTypeError) return json({ error: err.message }, 400);
        console.error(err);
        return json({ error: "Erreur serveur" }, 500);
      }
    };
  }

  async function body(req: Request): Promise<Record<string, unknown>> {
    try {
      const data = await req.json();
      if (data && typeof data === "object") return data as Record<string, unknown>;
    } catch {}
    throw new HttpError(400, "JSON invalide");
  }

  function baseUrl(req: Request): string {
    if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, "");
    const url = new URL(req.url);
    const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
    return `${proto}://${host}`;
  }

  // --- validation --------------------------------------------------------

  const str = (v: unknown, max = 2000): string | null => {
    if (v === undefined || v === null) return null;
    if (typeof v !== "string") throw new HttpError(400, "Champ invalide");
    const s = v.trim();
    if (s.length > max) throw new HttpError(400, "Texte trop long");
    return s || null;
  };

  const REPEATS = ["weekly", "monthly", "yearly"];
  const OCCASIONS = ["birthday", "wedding"];

  function parseEvent(b: Record<string, unknown>) {
    const title = str(b.title, 200);
    if (!title) throw new HttpError(400, "Le titre est obligatoire");
    const allDay = Boolean(b.all_day);
    let start = str(b.start, 40);
    let end = str(b.end, 40);
    if (!start) throw new HttpError(400, "La date de début est obligatoire");
    if (allDay) {
      if (!DATE_RE.test(start) || (end && !DATE_RE.test(end))) throw new HttpError(400, "Date invalide");
      if (!end || end <= start) end = nextDay(start);
    } else {
      const s = new Date(start);
      const e = end ? new Date(end) : null;
      if (isNaN(s.getTime()) || (e && isNaN(e.getTime()))) throw new HttpError(400, "Date invalide");
      start = s.toISOString();
      end = e && e > s ? e.toISOString() : null;
    }
    const repeat = str(b.repeat, 10);
    if (repeat && !REPEATS.includes(repeat)) throw new HttpError(400, "Répétition invalide");
    const until = repeat ? str(b.repeat_until, 10) : null;
    if (until && (!DATE_RE.test(until) || until < start.slice(0, 10))) throw new HttpError(400, "La date de fin de répétition est invalide");
    // Birthdays and wedding anniversaries are yearly, all-day dates whose age shows up each year.
    const occasion = repeat === "yearly" && allDay ? str(b.occasion, 10) : null;
    if (occasion && !OCCASIONS.includes(occasion)) throw new HttpError(400, "Occasion invalide");
    if (occasion) end = nextDay(start); // a birthday is one day, whatever the end field said
    return {
      title, start, end, all_day: allDay ? 1 : 0, location: str(b.location, 300), notes: str(b.notes),
      repeat, repeat_until: until, occasion, year_unknown: occasion && b.year_unknown ? 1 : 0,
    };
  }

  function parseItem(b: Record<string, unknown>) {
    const title = str(b.title, 200);
    if (!title) throw new HttpError(400, "Le titre est obligatoire");
    const url = str(b.url);
    if (url && !/^https?:\/\//i.test(url)) throw new HttpError(400, "Le lien doit commencer par http:// ou https://");
    const priority = Number(b.priority ?? 2);
    if (![1, 2, 3].includes(priority)) throw new HttpError(400, "Priorité invalide");
    return { title, url, price: str(b.price, 50), note: str(b.note), priority };
  }

  const CATEGORIES = ["sortie", "resto", "voyage", "nature", "maison", "autre"];
  const DURATIONS = ["soiree", "journee", "weekend"];

  function parseIdea(b: Record<string, unknown>) {
    const title = str(b.title, 200);
    if (!title) throw new HttpError(400, "Le titre est obligatoire");
    const category = str(b.category, 20) ?? "autre";
    if (!CATEGORIES.includes(category)) throw new HttpError(400, "Catégorie invalide");
    const duration = str(b.duration, 20);
    if (duration && !DURATIONS.includes(duration)) throw new HttpError(400, "Durée invalide");
    const url = str(b.url);
    if (url && !/^https?:\/\//i.test(url)) throw new HttpError(400, "Le lien doit commencer par http:// ou https://");
    return { title, category, duration, location: str(b.location, 300), url, note: str(b.note) };
  }

  function existingIdea(id: unknown) {
    const idea = q.idea.get(Number(id));
    if (!idea) throw new HttpError(404, "Idée introuvable");
    return idea;
  }

  /** Every idea, with who's up for it and the event it was planned as. */
  function allIdeas() {
    const votes = new Map<number, number[]>();
    for (const v of db.query<{ idea_id: number; user_id: number }, []>("SELECT idea_id, user_id FROM idea_votes").all()) {
      votes.set(v.idea_id, [...(votes.get(v.idea_id) ?? []), v.user_id]);
    }
    const rows = db
      .query<Record<string, unknown> & { id: number; event_id: number | null; e_start: string; e_end: string | null; e_all_day: number }, []>(
        `SELECT i.id, i.title, i.category, i.duration, i.location, i.url, i.note, i.created_by, i.created_at, i.event_id,
                e.start AS e_start, e.end AS e_end, e.all_day AS e_all_day
         FROM ideas i LEFT JOIN events e ON e.id = i.event_id
         ORDER BY i.created_at DESC, i.id DESC`,
      )
      .all();
    const summaries = folderSummaries();
    // Poll options, each with everyone's answer: { [userId]: "yes" | "maybe" | "no" }.
    const dates = new Map<number, { id: number; date: string; time: string | null; answers: Record<number, string> }[]>();
    const byId = new Map<number, { answers: Record<number, string> }>();
    for (const d of db.query<{ id: number; idea_id: number; date: string; time: string | null }, []>(
      "SELECT id, idea_id, date, time FROM idea_dates ORDER BY date, time",
    ).all()) {
      const option = { id: d.id, date: d.date, time: d.time, answers: {} };
      byId.set(d.id, option);
      dates.set(d.idea_id, [...(dates.get(d.idea_id) ?? []), option]);
    }
    for (const a of db.query<{ date_id: number; user_id: number; answer: string }, []>("SELECT * FROM idea_date_answers").all()) {
      byId.get(a.date_id)!.answers[a.user_id] = a.answer;
    }
    return rows.map(({ event_id, e_start, e_end, e_all_day, ...idea }) => ({
      ...idea,
      votes: votes.get(idea.id) ?? [],
      dates: dates.get(idea.id) ?? [],
      folder: summaries.get(idea.id) ?? { photos: 0, others: 0, cover: null },
      event: event_id ? { id: event_id, start: e_start, end: e_end, all_day: e_all_day } : null,
    }));
  }

  // --- wishlists ---------------------------------------------------------

  /**
   * The owner of a list must never learn anything about claims on it, so the
   * claim columns are only selected when the viewer is someone else.
   */
  function wishlistFor(ownerId: number, viewer: User) {
    const order = "ORDER BY i.priority DESC, i.created_at DESC";
    if (ownerId === viewer.id) {
      return db
        .query(`SELECT i.id, i.title, i.url, i.price, i.note, i.priority FROM wishlist_items i WHERE i.owner_id = ? ${order}`)
        .all(ownerId);
    }
    const rows = db
      .query<Record<string, unknown> & { claim_status: string | null; claimer_id: number | null; claimer_name: string | null }, [number]>(
        `SELECT i.id, i.title, i.url, i.price, i.note, i.priority,
                c.status AS claim_status, c.claimer_id, u.name AS claimer_name
         FROM wishlist_items i
         LEFT JOIN claims c ON c.item_id = i.id
         LEFT JOIN users u ON u.id = c.claimer_id
         WHERE i.owner_id = ? ${order}`,
      )
      .all(ownerId);
    return rows.map(({ claim_status, claimer_id, claimer_name, ...item }) => ({
      ...item,
      claim: claim_status ? { status: claim_status, by: claimer_name, mine: claimer_id === viewer.id } : null,
    }));
  }

  function ownItem(id: number, me: User) {
    const item = q.item.get(id);
    if (!item) throw new HttpError(404, "Introuvable");
    if (item.owner_id !== me.id) throw new HttpError(403, "Ce n'est pas ta liste");
    return item;
  }

  function othersItem(id: number, me: User) {
    const item = q.item.get(id);
    if (!item) throw new HttpError(404, "Introuvable");
    if (item.owner_id === me.id) throw new HttpError(403, "Pas de triche !");
    return item;
  }

  // --- static files ------------------------------------------------------

  const file = (path: string, type?: string, cache = "no-cache") =>
    new Response(Bun.file(path), { headers: { "Cache-Control": cache, ...(type ? { "Content-Type": type } : {}) } });

  // --- rate limits & Google sign-in -------------------------------------

  // Failed attempts are counted per client address (and per email for passwords): a family member
  // who mistypes a few times is fine, a password-guessing script stops after a handful of tries.
  const loginIpLimiter = createRateLimiter(20, RATE_WINDOW_MS);
  const loginEmailLimiter = createRateLimiter(5, RATE_WINDOW_MS);
  const linkLimiter = createRateLimiter(10, RATE_WINDOW_MS);
  const icsLimiter = createRateLimiter(10, RATE_WINDOW_MS);
  const passwordLimiter = createRateLimiter(5, RATE_WINDOW_MS);
  const ipOf = (req: Request, server: Server | undefined) => clientIp(req, server?.requestIP(req)?.address);
  const tooMany = (retryAfter: number) =>
    new Response(JSON.stringify({ error: "Trop de tentatives, réessaie dans quelques minutes" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter) },
    });

  const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

  /** Sends the browser to Google's consent screen, with a state and a nonce kept in a short-lived cookie. */
  function googleStart(req: Request, mode: "login" | "link") {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return new Response("Google sign-in is not configured", { status: 404 });
    const state = randomToken();
    const nonce = randomBytes(16).toString("base64url");
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: `${baseUrl(req)}/auth/google/callback`,
      response_type: "code",
      scope: "openid email",
      state,
      nonce,
      prompt: "select_account",
    }).toString();
    const secure = isHttps(req) ? "; Secure" : "";
    return new Response(null, {
      status: mode === "link" ? 303 : 302,
      headers: { Location: url.toString(), "Set-Cookie": `oauth_state=${state}.${mode}.${nonce}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=600${secure}` },
    });
  }

  const routes = {
    "/": () => file(join(PUBLIC_DIR, "index.html")),
    "/vendor/fullcalendar.js": () =>
      file(join(NODE_MODULES, "fullcalendar/index.global.min.js"), "text/javascript", "public, max-age=604800"),
    "/vendor/fullcalendar-fr.js": () =>
      file(join(NODE_MODULES, "@fullcalendar/core/locales/fr.global.min.js"), "text/javascript", "public, max-age=604800"),

    // PDF viewer (pdf.js, legacy build for older phones), loaded only when a PDF is opened.
    "/vendor/pdfjs/*": (req: BunRequest) => {
      let rel: string;
      try {
        rel = decodeURIComponent(new URL(req.url).pathname.slice("/vendor/pdfjs/".length));
      } catch {
        return new Response("Not found", { status: 404 });
      }
      const [dir, ...rest] = rel.split("/");
      const roots: Record<string, string> = { build: "legacy/build", cmaps: "cmaps", standard_fonts: "standard_fonts", wasm: "wasm", iccs: "iccs" };
      const root = roots[dir ?? ""];
      const name = rest.join("/");
      if (!root || !/^[\w.-]+$/.test(name)) return new Response("Not found", { status: 404 });
      return file(join(NODE_MODULES, "pdfjs-dist", root, name), name.endsWith(".mjs") ? "text/javascript" : undefined, "public, max-age=604800");
    },

    // Magic login link, e.g. printed on the birthday card as a QR code.
    "/l/:token": (req: BunRequest<"/l/:token">, server: Server) => {
      const ip = ipOf(req, server);
      if (linkLimiter.blocked(ip)) return tooMany(linkLimiter.retryAfter(ip));
      const user = q.userByLoginToken.get(req.params.token);
      if (!user) {
        linkLimiter.hit(ip);
        return new Response("Lien invalide ou expiré.", { status: 404 });
      }
      return new Response(null, {
        status: 302,
        headers: { Location: "/", "Set-Cookie": sessionCookie(req, createSession(user.id)) },
      });
    },

    // Public pages linked from Google's consent screen.
    "/confidentialite": () => file(join(PUBLIC_DIR, "confidentialite.html")),
    "/conditions": () => file(join(PUBLIC_DIR, "conditions.html")),

    "/api/config": () => json({ google: Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) }),

    // Google sign-in (OAuth authorization code flow). Only pre-created members can log in.
    // ?link=1 associates the Google account with the member who is already logged in,
    // for members whose email isn't a Google account.
    // Signing in is a GET (a link on the login page); linking an account changes the member's
    // settings, so it is a same-origin POST (a form in the "Moi" tab).
    "/auth/google": {
      GET: (req: BunRequest) => googleStart(req, "login"),
      POST: (req: BunRequest) => {
        if (!currentUser(req)) return new Response(null, { status: 303, headers: { Location: "/" } });
        return googleStart(req, "link");
      },
    },

    "/auth/google/callback": async (req: BunRequest) => {
      const [savedState, mode, nonce] = (req.cookies.get("oauth_state") ?? "").split(".");
      const secure = isHttps(req) ? "; Secure" : "";
      const back = (location: string) => {
        const headers = new Headers({ Location: location });
        headers.append("Set-Cookie", `oauth_state=; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
        return { headers, response: () => new Response(null, { status: 302, headers }) };
      };
      const fail = (reason: string) =>
        back(mode === "link" ? `/?link_error=${reason}#me` : `/?login_error=${reason}`).response();
      if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return fail("google");
      const params = new URL(req.url).searchParams;
      const code = params.get("code");
      if (!code || !savedState || !nonce || !safeEqual(params.get("state") ?? "", savedState)) return fail("google");

      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        body: new URLSearchParams({
          code,
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          redirect_uri: `${baseUrl(req)}/auth/google/callback`,
          grant_type: "authorization_code",
        }),
      });
      const tokens = (await res.json().catch(() => ({}))) as { id_token?: string };
      if (!res.ok || !tokens.id_token) return fail("google");

      // The ID token comes straight from Google's token endpoint over TLS (no signature check needed),
      // but its issuer, audience, expiry and our nonce are still checked.
      let claims: { iss?: string; aud?: string; exp?: number; nonce?: string; email?: string; email_verified?: boolean };
      try {
        claims = JSON.parse(Buffer.from(tokens.id_token.split(".")[1] ?? "", "base64url").toString());
      } catch {
        return fail("google");
      }
      if (
        !GOOGLE_ISSUERS.includes(claims.iss ?? "") ||
        claims.aud !== GOOGLE_CLIENT_ID ||
        typeof claims.exp !== "number" || claims.exp * 1000 < Date.now() ||
        !safeEqual(claims.nonce ?? "", nonce) ||
        !claims.email || !claims.email_verified
      ) return fail("google");

      if (mode === "link") {
        const me = currentUser(req);
        if (!me) return fail("google");
        if (q.googleEmailTaken.get(claims.email, claims.email, me.id)) return fail("taken");
        db.query("UPDATE users SET google_email = ? WHERE id = ?").run(claims.email, me.id);
        return back("/?linked=1#me").response();
      }

      const user = q.userByGoogleEmail.get(claims.email, claims.email);
      if (!user) return fail("unknown");
      const ok = back("/");
      ok.headers.append("Set-Cookie", sessionCookie(req, createSession(user.id)));
      return ok.response();
    },

    "/calendar.ics": (req: BunRequest, server: Server) => {
      const ip = ipOf(req, server);
      if (icsLimiter.blocked(ip)) return tooMany(icsLimiter.retryAfter(ip));
      const token = new URL(req.url).searchParams.get("token");
      if (!token || !safeEqual(token, icsToken(db))) {
        icsLimiter.hit(ip);
        return new Response("Forbidden", { status: 403 });
      }
      const ics = buildIcs({ name: CALENDAR_NAME, host: new URL(baseUrl(req)).host, events: q.events.all(), users: q.users.all() });
      return new Response(ics, {
        headers: { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'inline; filename="familly.ics"', "Cache-Control": "private, no-store" },
      });
    },
    "/api/login": {
      POST: async (req: BunRequest, server: Server) => {
        const b = await body(req).catch(() => ({}) as Record<string, unknown>);
        const ip = ipOf(req, server);
        const email = typeof b.email === "string" ? b.email.trim().toLowerCase().slice(0, 200) : "";
        if (loginIpLimiter.blocked(ip)) return tooMany(loginIpLimiter.retryAfter(ip));
        if (email && loginEmailLimiter.blocked(email)) return tooMany(loginEmailLimiter.retryAfter(email));
        const user = email ? q.userByEmail.get(email) : null;
        const ok =
          user?.password_hash && typeof b.password === "string" && b.password.length <= 1024 && (await Bun.password.verify(b.password, user.password_hash));
        if (!user || !ok) {
          loginIpLimiter.hit(ip);
          if (email) loginEmailLimiter.hit(email);
          return json({ error: "Email ou mot de passe incorrect" }, 401);
        }
        loginEmailLimiter.reset(email);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json", "Set-Cookie": sessionCookie(req, createSession(user.id)) },
        });
      },
    },

    "/api/logout": {
      POST: (req: BunRequest) => {
        const token = req.cookies.get("session");
        if (token) db.query("DELETE FROM sessions WHERE token = ?").run(token);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json", "Set-Cookie": sessionCookie(req, "", 0) },
        });
      },
    },

    "/api/me": {
      GET: api((req, me) =>
        json({
          user: me,
          icsUrl: `${baseUrl(req)}/calendar.ics?token=${icsToken(db)}`,
          loginUrl: `${baseUrl(req)}/l/${q.loginToken.get(me.id)!.login_token}`,
          googleEmail: q.googleEmail.get(me.id)!.google_email,
          hasPassword: Boolean(db.query<{ p: number }, [number]>("SELECT password_hash IS NOT NULL AS p FROM users WHERE id = ?").get(me.id)!.p),
          notify: parsePrefs(q.notify.get(me.id)!.notify),
        }),
      ),
      PUT: api(async (req, me) => {
        const b = await body(req);
        if (b.color !== undefined) {
          if (typeof b.color !== "string" || !COLOR_RE.test(b.color)) throw new HttpError(400, "Couleur invalide");
          db.query("UPDATE users SET color = ? WHERE id = ?").run(b.color, me.id);
        }
        if (b.avatar !== undefined) {
          if (typeof b.avatar !== "string" || !AVATAR_SEED_RE.test(b.avatar)) throw new HttpError(400, "Avatar invalide");
          db.query("UPDATE users SET avatar = ? WHERE id = ?").run(b.avatar, me.id);
        }
        if (b.notify !== undefined) {
          const n = b.notify as Record<string, unknown>;
          if (!n || typeof n !== "object" || Object.entries(n).some(([k, v]) => !NOTIFY_KINDS.includes(k as never) || typeof v !== "boolean")) {
            throw new HttpError(400, "Préférences invalides");
          }
          const prefs = { ...parsePrefs(q.notify.get(me.id)!.notify), ...n };
          db.query("UPDATE users SET notify = ? WHERE id = ?").run(JSON.stringify(prefs), me.id);
        }
        if (b.password !== undefined) {
          if (typeof b.password !== "string" || b.password.length < MIN_PASSWORD) {
            throw new HttpError(400, `Mot de passe trop court (${MIN_PASSWORD} caractères minimum)`);
          }
          if (b.password.length > 1024) throw new HttpError(400, "Mot de passe trop long");
          // Changing an existing password needs the current one (a borrowed, still-open phone can't lock its owner out).
          const current = db.query<{ password_hash: string | null }, [number]>("SELECT password_hash FROM users WHERE id = ?").get(me.id)!.password_hash;
          if (current) {
            const key = `user-${me.id}`;
            if (passwordLimiter.blocked(key)) throw new HttpError(429, "Trop de tentatives, réessaie dans quelques minutes");
            const given = b.current_password;
            if (typeof given !== "string" || given.length > 1024 || !(await Bun.password.verify(given, current))) {
              passwordLimiter.hit(key);
              throw new HttpError(403, "Mot de passe actuel incorrect");
            }
            passwordLimiter.reset(key);
          }
          db.query("UPDATE users SET password_hash = ? WHERE id = ?").run(await Bun.password.hash(b.password), me.id);
          // Every other device signs in again; this one stays signed in.
          db.query("DELETE FROM sessions WHERE user_id = ? AND token != ?").run(me.id, req.cookies.get("session") ?? "");
        }
        return json({ user: q.userById.get(me.id), notify: parsePrefs(q.notify.get(me.id)!.notify) });
      }),
    },

    // A new personal login link (the old link and QR code stop working) and every other device signed out.
    "/api/me/rotate-login": {
      POST: api((req, me) => {
        db.query("UPDATE users SET login_token = ? WHERE id = ?").run(randomToken(), me.id);
        db.query("DELETE FROM sessions WHERE user_id = ? AND token != ?").run(me.id, req.cookies.get("session") ?? "");
        return json({ loginUrl: `${baseUrl(req)}/l/${q.loginToken.get(me.id)!.login_token}` });
      }),
    },

    "/api/me/google": {
      DELETE: api((req, me) => {
        db.query("UPDATE users SET google_email = NULL WHERE id = ?").run(me.id);
        return json({ ok: true });
      }),
    },

    // QR code of the member's own login link, to log in another device by scanning it.
    "/api/me/qr.svg": {
      GET: api(async (req, me) => {
        const svg = await QRCode.toString(`${baseUrl(req)}/l/${q.loginToken.get(me.id)!.login_token}`, {
          type: "svg",
          margin: 1,
          color: { dark: "#17120e", light: "#ffffff" },
        });
        return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, no-store" } });
      }),
    },

    // The URL carries the seed (?v=), so a new face is a new URL and the image can be cached for good.
    "/api/avatars/:id": {
      GET: api((req: BunRequest<"/api/avatars/:id">) => {
        const user = q.userById.get(Number(req.params.id));
        if (!user?.avatar) throw new HttpError(404, "Introuvable");
        return new Response(avatarSvg(user.avatar), {
          headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, max-age=31536000, immutable" },
        });
      }),
    },

    "/api/users": {
      GET: api(() => json(q.users.all().map(({ email, ...u }) => u))),
    },

    "/api/events": {
      // Family events are few, so all of them are returned; birthdays are expanded for the requested range.
      GET: api((req) => {
        const params = new URL(req.url).searchParams;
        const from = (params.get("start") ?? new Date().toISOString()).slice(0, 10);
        const last = (params.get("end") ?? from).slice(0, 10);
        if (!DATE_RE.test(from) || !DATE_RE.test(last) || isNaN(Date.parse(from)) || isNaN(Date.parse(last))) throw new HttpError(400, "Date invalide");
        const span = (Date.parse(last) - Date.parse(from)) / 86400000;
        if (span < 0 || span > MAX_EVENT_RANGE_DAYS) throw new HttpError(400, `Période invalide (${MAX_EVENT_RANGE_DAYS} jours maximum)`);
        const to = nextDay(last);
        const birthdays = birthdaysBetween(q.users.all(), from, to).map((b) => ({
          id: `birthday-${b.user.id}-${b.date}`,
          type: "birthday",
          title: `🎂 ${b.user.name}${b.age ? ` (${b.age} ans)` : ""}`,
          start: b.date,
          all_day: 1,
          user_id: b.user.id,
          color: b.user.color,
        }));
        // Each event with its dates in the range: repeating ones expanded, one-offs as they are.
        const events = q.events.all();
        const occs = events.flatMap((e) =>
          occurrences(e, from, to).map((o) => ({ event_id: e.id, ...o, title: occurrenceTitle(e, o.start) })),
        );
        return json({ events, occurrences: occs, birthdays });
      }),
      // With an idea_id, the event is that idea being planned.
      POST: api(async (req, me) => {
        const b = await body(req);
        const e = parseEvent(b);
        const idea = b.idea_id != null ? existingIdea(b.idea_id) : null;
        const row = db
          .query<Event, [string, string, string | null, number, number, string | null, string | null, string | null, string | null, string | null, number]>(
            `INSERT INTO events (title, start, end, all_day, created_by, location, notes, repeat, repeat_until, occasion, year_unknown)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(e.title, e.start, e.end, e.all_day, me.id, e.location, e.notes, e.repeat, e.repeat_until, e.occasion, e.year_unknown)!;
        if (idea) db.query("UPDATE ideas SET event_id = ? WHERE id = ?").run(row.id, idea.id);
        const repeats = { weekly: ", chaque semaine", monthly: ", chaque mois", yearly: ", chaque année" };
        notifier.notify(notifier.others(me.id), "events", {
          title: idea ? `💡 ${me.name} a planifié une idée` : row.occasion ? `📌 ${me.name} a ajouté une date à retenir` : `📅 ${me.name} a ajouté un événement`,
          body: `${row.occasion ? occurrenceTitle(row, row.start) : row.title}\n${eventWhen(row).replace(/^./, (c) => c.toUpperCase())}${row.repeat ? repeats[row.repeat] : ""}`,
          url: "/#calendar",
          tag: `event-${row.id}`,
        });
        return json(row, 201);
      }),
    },

    "/api/events/:id": {
      PUT: api(async (req: BunRequest<"/api/events/:id">) => {
        const id = Number(req.params.id);
        if (!q.event.get(id)) throw new HttpError(404, "Introuvable");
        const e = parseEvent(await body(req));
        db.query(
          `UPDATE events SET title = ?, start = ?, end = ?, all_day = ?, location = ?, notes = ?,
           repeat = ?, repeat_until = ?, occasion = ?, year_unknown = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
        ).run(e.title, e.start, e.end, e.all_day, e.location, e.notes, e.repeat, e.repeat_until, e.occasion, e.year_unknown, id);
        return json(q.event.get(id));
      }),
      DELETE: api((req: BunRequest<"/api/events/:id">, me) => {
        const id = Number(req.params.id);
        const event = db.query<{ created_by: number | null }, [number]>("SELECT created_by FROM events WHERE id = ?").get(id);
        if (!event) throw new HttpError(404, "Introuvable");
        // Without an idea to return to, the folder goes to the trash: only its creator, an admin,
        // or someone whose own files are the only ones in it can do that.
        const orphaned = db.query<{ n: number }, [number, number, number]>(
          "SELECT COUNT(*) AS n FROM files WHERE event_id = ? AND NOT EXISTS (SELECT 1 FROM ideas WHERE event_id = ?) AND (uploaded_by IS NULL OR uploaded_by != ?)",
        ).get(id, id, me.id)!.n;
        if (orphaned && event.created_by !== me.id && !me.is_admin) throw new HttpError(403, "Le dossier contient des fichiers d'autres membres : seule la personne qui a créé l'événement peut le supprimer");
        // The idea it came from goes back in the box, with the folder.
        db.query("UPDATE files SET idea_id = (SELECT id FROM ideas WHERE event_id = ?) WHERE event_id = ? AND idea_id IS NULL").run(id, id);
        db.query("DELETE FROM events WHERE id = ?").run(id);
        files.sweep();
        return json({ ok: true });
      }),
    },

    "/api/wishlists/:userId": {
      GET: api((req: BunRequest<"/api/wishlists/:userId">, me) => {
        const owner = q.userById.get(Number(req.params.userId));
        if (!owner) throw new HttpError(404, "Introuvable");
        return json({ owner: { id: owner.id, name: owner.name }, items: wishlistFor(owner.id, me) });
      }),
    },

    "/api/wishlist": {
      POST: api(async (req, me) => {
        const i = parseItem(await body(req));
        const row = db
          .query("INSERT INTO wishlist_items (owner_id, title, url, price, note, priority) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
          .get(me.id, i.title, i.url, i.price, i.note, i.priority);
        announceWishlistItem(me);
        return json(row, 201);
      }),
    },

    "/api/wishlist/:id": {
      PUT: api(async (req: BunRequest<"/api/wishlist/:id">, me) => {
        const item = ownItem(Number(req.params.id), me);
        const i = parseItem(await body(req));
        db.query("UPDATE wishlist_items SET title = ?, url = ?, price = ?, note = ?, priority = ? WHERE id = ?").run(
          i.title, i.url, i.price, i.note, i.priority, item.id,
        );
        return json({ ok: true });
      }),
      DELETE: api((req: BunRequest<"/api/wishlist/:id">, me) => {
        const item = ownItem(Number(req.params.id), me);
        db.query("DELETE FROM wishlist_items WHERE id = ?").run(item.id);
        return json({ ok: true });
      }),
    },

    "/api/wishlist/:id/claim": {
      PUT: api(async (req: BunRequest<"/api/wishlist/:id/claim">, me) => {
        const item = othersItem(Number(req.params.id), me);
        const status = (await body(req)).status;
        if (status !== "claimed" && status !== "purchased") throw new HttpError(400, "Statut invalide");
        const existing = db.query<{ claimer_id: number }, [number]>("SELECT claimer_id FROM claims WHERE item_id = ?").get(item.id);
        if (existing && existing.claimer_id !== me.id) throw new HttpError(409, "Quelqu'un s'en occupe déjà");
        db.query(
          "INSERT INTO claims (item_id, claimer_id, status) VALUES (?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET status = excluded.status",
        ).run(item.id, me.id, status);
        return json({ ok: true });
      }),
      DELETE: api((req: BunRequest<"/api/wishlist/:id/claim">, me) => {
        const item = othersItem(Number(req.params.id), me);
        db.query("DELETE FROM claims WHERE item_id = ? AND claimer_id = ?").run(item.id, me.id);
        return json({ ok: true });
      }),
    },

    "/api/ideas": {
      GET: api(() => json(allIdeas())),
      POST: api(async (req, me) => {
        const i = parseIdea(await body(req));
        const row = db
          .query("INSERT INTO ideas (title, category, duration, location, url, note, created_by) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id")
          .get(i.title, i.category, i.duration, i.location, i.url, i.note, me.id);
        notifier.notify(notifier.others(me.id), "ideas", { title: `💡 Nouvelle idée de ${me.name}`, body: i.title, url: "/#ideas", tag: "ideas" });
        return json(row, 201);
      }),
    },

    // Ideas belong to the whole family: anyone can edit or remove one.
    "/api/ideas/:id": {
      PUT: api(async (req: BunRequest<"/api/ideas/:id">) => {
        const idea = existingIdea(req.params.id);
        const i = parseIdea(await body(req));
        db.query("UPDATE ideas SET title = ?, category = ?, duration = ?, location = ?, url = ?, note = ? WHERE id = ?").run(
          i.title, i.category, i.duration, i.location, i.url, i.note, idea.id,
        );
        return json({ ok: true });
      }),
      DELETE: api((req: BunRequest<"/api/ideas/:id">, me) => {
        const idea = db.query<{ id: number; event_id: number | null; created_by: number | null }, [number]>("SELECT id, event_id, created_by FROM ideas WHERE id = ?").get(existingIdea(req.params.id).id)!;
        // An unplanned idea's folder goes to the trash with it: not someone else's files, unless creator or admin.
        if (!idea.event_id && idea.created_by !== me.id && !me.is_admin) {
          const others = db.query<{ n: number }, [number, number]>("SELECT COUNT(*) AS n FROM files WHERE idea_id = ? AND (uploaded_by IS NULL OR uploaded_by != ?)").get(idea.id, me.id)!.n;
          if (others) throw new HttpError(403, "Le dossier contient des fichiers d'autres membres : seule la personne qui a proposé l'idée peut la supprimer");
        }
        // A planned idea's event stays in the calendar, and keeps the folder.
        if (idea.event_id) db.query("UPDATE files SET event_id = ? WHERE idea_id = ?").run(idea.event_id, idea.id);
        db.query("DELETE FROM ideas WHERE id = ?").run(idea.id);
        files.sweep();
        return json({ ok: true });
      }),
    },

    // "Partant·e !"
    "/api/ideas/:id/vote": {
      PUT: api((req: BunRequest<"/api/ideas/:id/vote">, me) => {
        const idea = existingIdea(req.params.id);
        const { changes } = db.query("INSERT OR IGNORE INTO idea_votes (idea_id, user_id) VALUES (?, ?)").run(idea.id, me.id);
        if (changes && idea.created_by && idea.created_by !== me.id) {
          notifier.notify([idea.created_by], "ideas", { title: `🙋 ${me.name} en est !`, body: `Pour « ${idea.title} »`, url: "/#ideas", tag: `idea-${idea.id}` });
        }
        return json({ ok: true });
      }),
      DELETE: api((req: BunRequest<"/api/ideas/:id/vote">, me) => {
        db.query("DELETE FROM idea_votes WHERE idea_id = ? AND user_id = ?").run(existingIdea(req.params.id).id, me.id);
        return json({ ok: true });
      }),
    },

    // The poll's dates, replaced as a whole; dates kept from before keep their answers.
    "/api/ideas/:id/dates": {
      PUT: api(async (req: BunRequest<"/api/ideas/:id/dates">, me) => {
        const idea = existingIdea(req.params.id);
        const list = (await body(req)).dates;
        if (!Array.isArray(list) || list.length > 8) throw new HttpError(400, "Jusqu'à 8 dates");
        const wanted = new Map<string, { date: string; time: string | null }>();
        for (const d of list as Record<string, unknown>[]) {
          const date = str(d?.date, 10);
          const time = str(d?.time, 5);
          if (!date || !DATE_RE.test(date) || (time && !/^\d{2}:\d{2}$/.test(time))) throw new HttpError(400, "Date invalide");
          wanted.set(`${date} ${time ?? ""}`, { date, time });
        }
        const existing = db.query<{ id: number; date: string; time: string | null }, [number]>(
          "SELECT id, date, time FROM idea_dates WHERE idea_id = ?",
        ).all(idea.id);
        const had = existing.length > 0;
        db.transaction(() => {
          for (const e of existing) {
            if (!wanted.delete(`${e.date} ${e.time ?? ""}`)) db.query("DELETE FROM idea_dates WHERE id = ?").run(e.id);
          }
          for (const d of wanted.values()) {
            db.query("INSERT INTO idea_dates (idea_id, date, time) VALUES (?, ?, ?)").run(idea.id, d.date, d.time);
          }
        })();
        if (!had && list.length) {
          notifier.notify(notifier.others(me.id), "ideas", {
            title: `🗳️ ${me.name} propose des dates`,
            body: `Pour « ${idea.title} » : dis quand tu es dispo`,
            url: "/#ideas",
            tag: `idea-dates-${idea.id}`,
          });
        }
        return json({ ok: true });
      }),
    },

    "/api/idea-dates/:id/answer": {
      PUT: api(async (req: BunRequest<"/api/idea-dates/:id/answer">, me) => {
        const answer = (await body(req)).answer;
        if (answer !== "yes" && answer !== "maybe" && answer !== "no") throw new HttpError(400, "Réponse invalide");
        const id = Number(req.params.id);
        if (!db.query("SELECT 1 FROM idea_dates WHERE id = ?").get(id)) throw new HttpError(404, "Date introuvable");
        db.query(
          "INSERT INTO idea_date_answers (date_id, user_id, answer) VALUES (?, ?, ?) ON CONFLICT(date_id, user_id) DO UPDATE SET answer = excluded.answer",
        ).run(id, me.id, answer);
        return json({ ok: true });
      }),
      DELETE: api((req: BunRequest<"/api/idea-dates/:id/answer">, me) => {
        db.query("DELETE FROM idea_date_answers WHERE date_id = ? AND user_id = ?").run(Number(req.params.id), me.id);
        return json({ ok: true });
      }),
    },

    "/api/folder": {
      GET: api((req, me) => {
        const folder = folderOf(new URL(req.url).searchParams);
        if (folder.queue_id) canSeeQueue(folder.queue_id, me);
        return json({ ...folder, files: folderFiles(folder).map(publicFile) });
      }),
      // One file per request (multipart: file, and for photos an optional JPEG thumbnail made by the browser).
      POST: api(async (req, me) => {
        const folder = folderOf(new URL(req.url).searchParams);
        if (folder.queue_id) canSeeQueue(folder.queue_id, me);
        const form = await req.formData().catch(() => null);
        const file = form?.get("file");
        if (!(file instanceof File) || !file.size) throw new HttpError(400, "Aucun fichier");
        if (file.size > MAX_FILE_BYTES) throw new HttpError(413, "Fichier trop gros (25 Mo maximum)");
        const thumb = form!.get("thumb");
        const dim = (k: string) => {
          const n = Number(form!.get(k));
          return Number.isInteger(n) && n > 0 && n < 100000 ? n : null;
        };
        // Uploads go to the event when there is one, so they stay with it if the idea is deleted.
        const row = await files.save(file, thumb instanceof Blob ? thumb : null, {
          idea_id: folder.event_id ? null : folder.idea_id,
          event_id: folder.event_id,
          queue_id: folder.queue_id ?? null,
          width: dim("width"),
          height: dim("height"),
          uploaded_by: me.id,
        });
        if (!folder.queue_id) announceFiles(me, folder, isPhoto(row.mime));
        return json(publicFile(row), 201);
      }),
    },

    "/api/files/:id": {
      // ?download=1 forces a download; otherwise images and PDFs open in the browser.
      // A PDF is never rendered by the browser itself: the app's pdf.js viewer fetches it, and opening
      // the URL directly downloads it. Everything is served sandboxed.
      GET: api(async (req: BunRequest<"/api/files/:id">, me) => {
        const f = visibleFile(Number(req.params.id), me);
        const pdf = f.mime === "application/pdf";
        const inline = INLINE_TYPES.has(f.mime) && !new URL(req.url).searchParams.has("download");
        return new Response(Bun.file(files.pathOf(f.token)), {
          headers: {
            "Content-Type": inline ? f.mime : "application/octet-stream",
            "Content-Disposition": `${inline && !pdf ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cache-Control": "private, max-age=31536000, immutable",
          },
        });
      }),
      // The person who added it, or an admin.
      DELETE: api((req: BunRequest<"/api/files/:id">, me) => {
        const f = db.query<FileRow, [number]>("SELECT * FROM files WHERE id = ?").get(Number(req.params.id));
        if (!f) throw new HttpError(404, "Fichier introuvable");
        if (f.uploaded_by !== me.id && !me.is_admin) throw new HttpError(403, "Seule la personne qui l'a ajouté peut le supprimer");
        files.remove([f]);
        return json({ ok: true });
      }),
    },

    "/api/files/:id/thumb": {
      GET: api((req: BunRequest<"/api/files/:id/thumb">, me) => {
        const f = visibleFile(Number(req.params.id), me);
        if (!f.has_thumb && (!INLINE_TYPES.has(f.mime) || f.mime === "application/pdf")) throw new HttpError(404, "Pas d'aperçu");
        return new Response(Bun.file(f.has_thumb ? files.thumbOf(f.token) : files.pathOf(f.token)), {
          headers: {
            "Content-Type": f.has_thumb ? "image/jpeg" : f.mime,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cache-Control": "private, max-age=31536000, immutable",
          },
        });
      }),
    },

    "/api/recipes": {
      GET: api(() => json(recipeSummaries())),
    },

    "/api/recipes/:id": {
      GET: api((req: BunRequest<"/api/recipes/:id">) => {
        const r = db.query<{ id: number; data: string; created_by: number | null; submitted_at: string | null; created_at: string }, [number]>(
          "SELECT id, data, created_by, submitted_at, created_at FROM recipes WHERE id = ?",
        ).get(Number(req.params.id));
        if (!r) throw new HttpError(404, "Recette introuvable");
        return json({
          id: r.id,
          created_by: r.created_by,
          created_at: r.created_at,
          recipe: JSON.parse(r.data),
          cooks: db.query("SELECT id, user_id, cooked_on, rating, notes FROM recipe_cooks WHERE recipe_id = ? ORDER BY cooked_on DESC, id DESC").all(r.id),
          comments: db.query("SELECT id, user_id, section, after_index, text, created_at FROM recipe_comments WHERE recipe_id = ? ORDER BY id").all(r.id),
          images: recipeImages(r.id),
          sources: recipeSources(r.id),
        });
      }),
      // Whoever sent it, or an admin.
      DELETE: api((req: BunRequest<"/api/recipes/:id">, me) => {
        const r = db.query<{ id: number; created_by: number | null }, [number]>("SELECT id, created_by FROM recipes WHERE id = ?").get(Number(req.params.id));
        if (!r) throw new HttpError(404, "Recette introuvable");
        if (r.created_by !== me.id && !me.is_admin) throw new HttpError(403, "Seule la personne qui l'a ajoutée peut la supprimer");
        db.query("DELETE FROM recipes WHERE id = ?").run(r.id);
        files.sweep(); // its pictures go to the trash
        return json({ ok: true });
      }),
    },

    // "Je l'ai faite": the cooking log.
    "/api/recipes/:id/cooks": {
      POST: api(async (req: BunRequest<"/api/recipes/:id/cooks">, me) => {
        const id = Number(req.params.id);
        if (!db.query("SELECT 1 FROM recipes WHERE id = ?").get(id)) throw new HttpError(404, "Recette introuvable");
        const b = await body(req);
        const on = str(b.cooked_on, 10) ?? new Date().toISOString().slice(0, 10);
        if (!DATE_RE.test(on)) throw new HttpError(400, "Date invalide");
        const rating = b.rating === null || b.rating === undefined ? null : Number(b.rating);
        if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) throw new HttpError(400, "Note de 1 à 5");
        const row = db.query("INSERT INTO recipe_cooks (recipe_id, user_id, cooked_on, rating, notes) VALUES (?, ?, ?, ?, ?) RETURNING id")
          .get(id, me.id, on, rating, str(b.notes, 2000));
        return json(row, 201);
      }),
    },

    "/api/recipe-cooks/:id": {
      DELETE: api((req: BunRequest<"/api/recipe-cooks/:id">, me) => {
        const c = db.query<{ id: number; user_id: number | null }, [number]>("SELECT id, user_id FROM recipe_cooks WHERE id = ?").get(Number(req.params.id));
        if (!c) throw new HttpError(404, "Introuvable");
        if (c.user_id !== me.id && !me.is_admin) throw new HttpError(403, "Ce n'est pas ton entrée");
        db.query("DELETE FROM recipe_cooks WHERE id = ?").run(c.id);
        return json({ ok: true });
      }),
    },

    "/api/recipes/:id/comments": {
      POST: api(async (req: BunRequest<"/api/recipes/:id/comments">, me) => {
        const r = db.query<{ data: string }, [number]>("SELECT data FROM recipes WHERE id = ?").get(Number(req.params.id));
        if (!r) throw new HttpError(404, "Recette introuvable");
        const b = await body(req);
        const text = str(b.text, 500);
        if (!text) throw new HttpError(400, "Le commentaire est vide");
        if (b.section !== "ingredients" && b.section !== "steps") throw new HttpError(400, "Emplacement invalide");
        const d = JSON.parse(r.data) as ReturnType<typeof parseRecipe>;
        const lines = b.section === "steps" ? d.steps.length : d.ingredient_groups.reduce((n, g) => n + g.items.length, 0);
        const after = Number(b.after_index);
        if (!Number.isInteger(after) || after < -1 || after >= lines) throw new HttpError(400, "Emplacement invalide");
        const row = db.query("INSERT INTO recipe_comments (recipe_id, user_id, section, after_index, text) VALUES (?, ?, ?, ?, ?) RETURNING id")
          .get(Number(req.params.id), me.id, b.section, after, text);
        return json(row, 201);
      }),
    },

    "/api/recipe-comments/:id": {
      DELETE: api((req: BunRequest<"/api/recipe-comments/:id">, me) => {
        const c = db.query<{ id: number; user_id: number | null }, [number]>("SELECT id, user_id FROM recipe_comments WHERE id = ?").get(Number(req.params.id));
        if (!c) throw new HttpError(404, "Introuvable");
        if (c.user_id !== me.id && !me.is_admin) throw new HttpError(403, "Ce n'est pas ton commentaire");
        db.query("DELETE FROM recipe_comments WHERE id = ?").run(c.id);
        return json({ ok: true });
      }),
    },

    // Sent recipes waiting for /recette, shown as they came in.
    "/api/recipe-queue": {
      // Everyone sees what's waiting; the files and pasted text stay with the sender (and admins) until published.
      GET: api((req, me) =>
        json(
          db.query<QueueRow, []>("SELECT * FROM recipe_queue ORDER BY created_at, id").all().map((row) =>
            row.submitted_by === me.id || me.is_admin ? queueWithFiles(row) : { ...row, text: null, files: [] },
          ),
        ),
      ),
      // The files are added afterwards through /api/folder?queue=ID, with the usual progress bar.
      POST: api(async (req, me) => {
        const b = await body(req);
        const row = db
          .query<QueueRow, [string | null, string | null, string | null, number]>(
            "INSERT INTO recipe_queue (title, text, note, submitted_by) VALUES (?, ?, ?, ?) RETURNING *",
          )
          .get(str(b.title, 120), str(b.text, 50000), str(b.note, 1000), me.id)!;
        return json(row, 201);
      }),
    },

    "/api/recipe-queue/:id": {
      DELETE: api((req: BunRequest<"/api/recipe-queue/:id">, me) => {
        const item = queueItem(Number(req.params.id));
        if (!item) throw new HttpError(404, "Introuvable");
        if (item.submitted_by !== me.id && !me.is_admin) throw new HttpError(403, "Ce n'est pas ton envoi");
        db.query("DELETE FROM recipe_queue WHERE id = ?").run(item.id);
        files.sweep();
        return json({ ok: true });
      }),
    },

    // --- processing API, for /recette (bearer token) ---

    "/api/processing/queue": {
      GET: processing((req) => {
        const limit = Math.min(20, Math.max(1, Number(new URL(req.url).searchParams.get("limit")) || 5));
        const rows = db
          .query<QueueRow & { submitted_by_name: string | null }, [number]>(
            `SELECT q.*, u.name AS submitted_by_name FROM recipe_queue q LEFT JOIN users u ON u.id = q.submitted_by
             WHERE q.status = 'pending' ORDER BY q.created_at, q.id LIMIT ?`,
          )
          .all(limit);
        return json(rows.map(queueWithFiles));
      }),
    },

    "/api/processing/files/:id": {
      GET: processing((req: BunRequest<"/api/processing/files/:id">) => {
        const f = db.query<FileRow, [number]>("SELECT * FROM files WHERE id = ? AND queue_id IS NOT NULL").get(Number(req.params.id));
        if (!f) throw new HttpError(404, "Fichier introuvable");
        return new Response(Bun.file(files.pathOf(f.token)), { headers: { "Content-Type": f.mime } });
      }),
    },

    // The structured recipe for a submission: validated, saved, and the original sources archived on the recipe.
    // ?keep=1 clones sources onto the recipe and keeps the submission for another recipe from the same pages.
    "/api/processing/queue/:id/recipe": {
      POST: processing(async (req: BunRequest<"/api/processing/queue/:id/recipe">) => {
        const item = queueItem(Number(req.params.id));
        if (!item) throw new HttpError(404, "Envoi introuvable");
        let recipe;
        try {
          recipe = parseRecipe(await req.json().catch(() => null));
        } catch (err) {
          if (err instanceof RecipeError) throw new HttpError(422, err.message);
          throw err;
        }
        const row = db
          .query<{ id: number }, [string, string, number | null, string]>(
            "INSERT INTO recipes (title, data, created_by, submitted_at) VALUES (?, ?, ?, ?) RETURNING id",
          )
          .get(recipe.title, JSON.stringify(recipe), item.submitted_by, item.created_at)!;
        if (new URL(req.url).searchParams.has("keep")) {
          files.cloneToRecipe(folderFiles({ idea_id: null, event_id: null, queue_id: item.id }), row.id);
        } else {
          db.query("UPDATE files SET recipe_id = ?, queue_id = NULL, role = 'source' WHERE queue_id = ?").run(row.id, item.id);
          db.query("DELETE FROM recipe_queue WHERE id = ?").run(item.id);
          files.sweep();
        }
        const by = item.submitted_by ? q.userById.get(item.submitted_by) : null;
        // Only the sender hears about it.
        if (by) notifier.notify([by.id], "recipes", { title: "🍲 Ta recette est prête", body: recipe.title, url: `/?recipe=${row.id}#recipes`, tag: `recipe-${row.id}` });
        return json({ id: row.id, title: recipe.title }, 201);
      }),
    },

    // Checks a recipe without saving it (the automated worker validates every recipe of a page before publishing any).
    "/api/processing/validate": {
      POST: processing(async (req) => {
        try {
          const recipe = parseRecipe(await req.json().catch(() => null));
          return json({ ok: true, title: recipe.title });
        } catch (err) {
          if (err instanceof RecipeError) throw new HttpError(422, err.message);
          throw err;
        }
      }),
    },

    // Unreadable or not a recipe: the sender sees why and can send it again.
    "/api/processing/queue/:id/reject": {
      POST: processing(async (req: BunRequest<"/api/processing/queue/:id/reject">) => {
        const item = queueItem(Number(req.params.id));
        if (!item) throw new HttpError(404, "Envoi introuvable");
        const reason = str((await req.json().catch(() => ({}))).reason, 500) ?? "Impossible de lire cette recette";
        db.query("UPDATE recipe_queue SET status = 'rejected', reject_reason = ? WHERE id = ?").run(reason, item.id);
        return json({ ok: true });
      }),
    },

    // Corrections to a published recipe, and its pictures (cropped from the sources by /recette).
    "/api/processing/recipes/:id": {
      GET: processing((req: BunRequest<"/api/processing/recipes/:id">) => {
        const r = recipeRow(Number(req.params.id));
        if (!r) throw new HttpError(404, "Recette introuvable");
        return json({ id: r.id, created_by: r.created_by, recipe: JSON.parse(r.data), images: recipeImages(r.id), sources: recipeSources(r.id) });
      }),
      PUT: processing(async (req: BunRequest<"/api/processing/recipes/:id">) => {
        const r = recipeRow(Number(req.params.id));
        if (!r) throw new HttpError(404, "Recette introuvable");
        let recipe;
        try {
          recipe = parseRecipe(await req.json().catch(() => null));
        } catch (err) {
          if (err instanceof RecipeError) throw new HttpError(422, err.message);
          throw err;
        }
        db.query("UPDATE recipes SET title = ?, data = ? WHERE id = ?").run(recipe.title, JSON.stringify(recipe), r.id);
        return json({ id: r.id, title: recipe.title });
      }),
    },

    "/api/processing/recipes/:id/images": {
      // Multipart: file (JPEG), thumb (JPEG), width, height, role ("hero" or "gallery").
      POST: processing(async (req: BunRequest<"/api/processing/recipes/:id/images">) => {
        const r = recipeRow(Number(req.params.id));
        if (!r) throw new HttpError(404, "Recette introuvable");
        const form = await req.formData().catch(() => null);
        const file = form?.get("file");
        if (!(file instanceof File) || !file.size) throw new HttpError(400, "Aucun fichier");
        if (!file.type.startsWith("image/")) throw new HttpError(400, "Image attendue");
        if (file.size > MAX_FILE_BYTES) throw new HttpError(413, "Image trop grosse (25 Mo maximum)");
        const role = form!.get("role") === "hero" ? "hero" : "gallery";
        const dim = (k: string) => {
          const n = Number(form!.get(k));
          return Number.isInteger(n) && n > 0 && n < 100000 ? n : null;
        };
        const thumb = form!.get("thumb");
        const row = await files.save(file, thumb instanceof Blob ? thumb : null, {
          idea_id: null, event_id: null, recipe_id: r.id, role, width: dim("width"), height: dim("height"), uploaded_by: r.created_by,
        }, ["image/jpeg", "image/png", "image/webp", "image/gif"]);
        return json(publicFile(row), 201);
      }),
    },

    "/api/processing/images/:id": {
      DELETE: processing((req: BunRequest<"/api/processing/images/:id">) => {
        const f = db.query<FileRow, [number]>("SELECT * FROM files WHERE id = ? AND recipe_id IS NOT NULL AND (role IS NULL OR role != 'source')").get(Number(req.params.id));
        if (!f) throw new HttpError(404, "Image introuvable");
        files.remove([f]);
        return json({ ok: true });
      }),
    },

    // A hand-written note from the original, slipped between two lines, in the sender's name.
    "/api/processing/recipes/:id/comments": {
      POST: processing(async (req: BunRequest<"/api/processing/recipes/:id/comments">) => {
        const r = recipeRow(Number(req.params.id));
        if (!r) throw new HttpError(404, "Recette introuvable");
        const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const text = str(b.text, 500);
        if (!text) throw new HttpError(400, "Le commentaire est vide");
        if (b.section !== "ingredients" && b.section !== "steps") throw new HttpError(400, "section : ingredients ou steps");
        const d = JSON.parse(r.data) as ReturnType<typeof parseRecipe>;
        const lines = b.section === "steps" ? d.steps.length : d.ingredient_groups.reduce((n, g) => n + g.items.length, 0);
        const after = Number(b.after_index);
        if (!Number.isInteger(after) || after < -1 || after >= lines) throw new HttpError(400, `after_index : de -1 à ${lines - 1}`);
        const row = db.query("INSERT INTO recipe_comments (recipe_id, user_id, section, after_index, text) VALUES (?, ?, ?, ?, ?) RETURNING id")
          .get(r.id, r.created_by, b.section, after, text);
        return json(row, 201);
      }),
    },

    // Everything the tab needs: the sections, the list, the catalogue to search, the route plans.
    "/api/shopping": {
      GET: api(() =>
        json({
          sections: shopSections(),
          list: shoppingList(),
          catalog: db.query("SELECT * FROM grocery_items ORDER BY times_asked DESC, name COLLATE NOCASE").all(),
          routes: shopRoutes(),
        }),
      ),
    },

    // Replace the sections with the editor's full, ordered list. Existing ones are sent with their key;
    // the items of a removed section go to `move[key]` (a kept section), or the last one when unsaid.
    "/api/shopping/sections": {
      PUT: api(async (req, me) => {
        needSectionEditor(me);
        const b = await body(req);
        const before = sectionKeys();
        let edits;
        try {
          edits = parseSectionEdits(b.sections, before);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        const keys = edits.map((s) => s.key ?? `s_${randomToken(6)}`);
        const removed = before.filter((k) => !keys.includes(k));
        const move = b.move && typeof b.move === "object" ? (b.move as Record<string, unknown>) : {};
        const fallback = keys[keys.length - 1]!;
        db.transaction(() => {
          const upsert = db.query(
            "INSERT INTO shop_sections (key, emoji, name, position) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET emoji = excluded.emoji, name = excluded.name, position = excluded.position",
          );
          edits.forEach((s, i) => upsert.run(keys[i]!, s.emoji, s.name, i));
          for (const k of removed) {
            const to = typeof move[k] === "string" && keys.includes(move[k] as string) ? (move[k] as string) : fallback;
            db.query("UPDATE grocery_items SET section = ? WHERE section = ?").run(to, k);
            db.query("DELETE FROM shop_sections WHERE key = ?").run(k);
          }
        })();
        return json(shopSections());
      }),
    },

    // A new catalogue item (a name already known returns that item, unchanged).
    "/api/shopping/items": {
      POST: api(async (req, me) => {
        const f = parseItemFields(await body(req));
        const existing = db.query<GroceryItem, [string]>("SELECT * FROM grocery_items WHERE name = ?").get(f.name);
        if (existing) return json(existing);
        const row = db
          .query<GroceryItem, [string, string, number, string | null, number]>(
            "INSERT INTO grocery_items (name, section, default_qty, unit, created_by) VALUES (?, ?, ?, ?, ?) RETURNING *",
          )
          .get(f.name, f.section, f.default_qty, f.unit, me.id)!;
        return json(row, 201);
      }),
    },

    // Edit a catalogue item. Fields left out keep their value, so `{ section }` alone moves it to another section.
    "/api/shopping/items/:id": {
      PUT: api(async (req: BunRequest<"/api/shopping/items/:id">) => {
        const item = groceryItem(Number(req.params.id));
        if (!item) throw new HttpError(404, "Article introuvable");
        const b = await body(req);
        const pick = (k: "name" | "section" | "default_qty" | "unit") => (b[k] === undefined ? item[k] : b[k]);
        const f = parseItemFields({ name: pick("name"), section: pick("section"), default_qty: pick("default_qty"), unit: pick("unit") });
        const clash = db.query<{ id: number }, [string, number]>("SELECT id FROM grocery_items WHERE name = ? AND id != ?").get(f.name, item.id);
        if (clash) throw new HttpError(409, "Un article porte déjà ce nom");
        db.query("UPDATE grocery_items SET name = ?, section = ?, default_qty = ?, unit = ? WHERE id = ?").run(f.name, f.section, f.default_qty, f.unit, item.id);
        return json(groceryItem(item.id));
      }),
      DELETE: api((req: BunRequest<"/api/shopping/items/:id">) => {
        const item = groceryItem(Number(req.params.id));
        if (!item) throw new HttpError(404, "Article introuvable");
        db.query("DELETE FROM grocery_items WHERE id = ?").run(item.id);
        return json({ ok: true });
      }),
    },

    // Add to the list; an item already waiting gets the quantity added instead of a second line.
    "/api/shopping/list": {
      POST: api(async (req, me) => {
        const b = await body(req);
        const item = groceryItem(Number(b.item_id));
        if (!item) throw new HttpError(404, "Article introuvable");
        let qty;
        try {
          qty = b.qty === undefined || b.qty === null || b.qty === "" ? item.default_qty : parseQty(b.qty);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        const note = str(b.note, 200);
        db.query("UPDATE grocery_items SET times_asked = times_asked + 1, last_asked_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?").run(item.id);
        const waiting = db.query<{ id: number; qty: number }, [number]>("SELECT id, qty FROM shopping_list WHERE item_id = ? AND checked_at IS NULL").get(item.id);
        if (waiting) {
          db.query("UPDATE shopping_list SET qty = ?, note = COALESCE(?, note) WHERE id = ?").run(Math.round((waiting.qty + qty) * 100) / 100, note, waiting.id);
          return json({ id: waiting.id, merged: true });
        }
        const row = db.query("INSERT INTO shopping_list (item_id, qty, note, added_by) VALUES (?, ?, ?, ?) RETURNING id").get(item.id, qty, note, me.id);
        return json(row, 201);
      }),
    },

    "/api/shopping/list/:id": {
      // qty / note by anyone; "checked" (in the cart) by a buyer.
      PUT: api(async (req: BunRequest<"/api/shopping/list/:id">, me) => {
        const id = Number(req.params.id);
        if (!db.query("SELECT 1 FROM shopping_list WHERE id = ?").get(id)) throw new HttpError(404, "Introuvable");
        const b = await body(req);
        if (b.qty !== undefined) {
          try {
            db.query("UPDATE shopping_list SET qty = ? WHERE id = ?").run(parseQty(b.qty), id);
          } catch (err) {
            throw new HttpError(400, (err as Error).message);
          }
        }
        if (b.note !== undefined) db.query("UPDATE shopping_list SET note = ? WHERE id = ?").run(str(b.note, 200), id);
        if (b.checked !== undefined) {
          needBuyer(me);
          if (b.checked) db.query("UPDATE shopping_list SET checked_by = ?, checked_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?").run(me.id, id);
          else db.query("UPDATE shopping_list SET checked_by = NULL, checked_at = NULL WHERE id = ?").run(id);
        }
        return json({ ok: true });
      }),
      DELETE: api((req: BunRequest<"/api/shopping/list/:id">) => {
        const row = db.query<{ id: number }, [number]>("SELECT id FROM shopping_list WHERE id = ?").get(Number(req.params.id));
        if (!row) throw new HttpError(404, "Introuvable");
        db.query("DELETE FROM shopping_list WHERE id = ?").run(row.id);
        return json({ ok: true });
      }),
    },

    // End of the trip: what's in the cart leaves the list, the rest stays for next time.
    "/api/shopping/finish": {
      POST: api((req, me) => {
        needBuyer(me);
        const { changes } = db.query("DELETE FROM shopping_list WHERE checked_at IS NOT NULL").run();
        return json({ removed: changes });
      }),
    },

    "/api/shopping/routes": {
      POST: api(async (req, me) => {
        needBuyer(me);
        const b = await body(req);
        const name = str(b.name, 60);
        if (!name) throw new HttpError(400, "Donne un nom au parcours (le magasin)");
        let sections;
        try {
          sections = parseRoute(b.sections, sectionKeys());
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        const row = db.query("INSERT INTO shop_routes (name, sections, created_by) VALUES (?, ?, ?) RETURNING id").get(name, JSON.stringify(sections), me.id);
        return json(row, 201);
      }),
    },

    "/api/shopping/routes/:id": {
      PUT: api(async (req: BunRequest<"/api/shopping/routes/:id">, me) => {
        needBuyer(me);
        const id = Number(req.params.id);
        if (!db.query("SELECT 1 FROM shop_routes WHERE id = ?").get(id)) throw new HttpError(404, "Parcours introuvable");
        const b = await body(req);
        const name = str(b.name, 60);
        if (!name) throw new HttpError(400, "Donne un nom au parcours (le magasin)");
        let sections;
        try {
          sections = parseRoute(b.sections, sectionKeys());
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        db.query("UPDATE shop_routes SET name = ?, sections = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?").run(name, JSON.stringify(sections), id);
        return json({ ok: true });
      }),
      DELETE: api((req: BunRequest<"/api/shopping/routes/:id">, me) => {
        needBuyer(me);
        db.query("DELETE FROM shop_routes WHERE id = ?").run(Number(req.params.id));
        return json({ ok: true });
      }),
    },

    // Roles, set by an admin.
    "/api/users/:id/roles": {
      PUT: api(async (req: BunRequest<"/api/users/:id/roles">, me) => {
        if (!me.is_admin) throw new HttpError(403, "Réservé aux admins");
        const user = q.userById.get(Number(req.params.id));
        if (!user) throw new HttpError(404, "Membre introuvable");
        const b = await body(req);
        if (typeof b.is_buyer !== "boolean") throw new HttpError(400, "is_buyer : vrai ou faux");
        db.query("UPDATE users SET is_buyer = ? WHERE id = ?").run(b.is_buyer ? 1 : 0, user.id);
        return json(q.userById.get(user.id));
      }),
    },

    "/api/push/key": {
      GET: api(() => json({ publicKey: vapidKeys(db).publicKey })),
    },

    // One row per device; a device that changes hands follows its new owner.
    "/api/push/subscribe": {
      POST: api(async (req, me) => {
        const b = await body(req);
        const keys = (b.keys ?? {}) as Record<string, unknown>;
        const endpoint = str(b.endpoint, 1000);
        const p256dh = str(keys.p256dh, 200);
        const auth = str(keys.auth, 100);
        if (!endpoint || !isAllowedPushEndpoint(endpoint) || !p256dh || !auth) throw new HttpError(400, "Abonnement invalide");
        db.query(
          `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth) VALUES (?, ?, ?, ?)
           ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
        ).run(endpoint, me.id, p256dh, auth);
        return json({ ok: true });
      }),
      DELETE: api(async (req, me) => {
        const endpoint = str((await body(req)).endpoint, 1000);
        db.query("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?").run(endpoint, me.id);
        return json({ ok: true });
      }),
    },

    "/api/push/test": {
      POST: api(async (req, me) => {
        const devices = await notifier.toDevices(me.id, {
          title: "🔔 Ça marche !",
          body: `Les notifications Familly arrivent bien, ${me.name}.`,
          url: "/#me",
          tag: "test",
        });
        return json({ devices });
      }),
    },

    "/api/*": () => json({ error: "Introuvable" }, 404),
  };

  async function fallback(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return new Response("Not found", { status: 404 });
    }
    const path = join(PUBLIC_DIR, decoded);
    if (path.startsWith(PUBLIC_DIR + "/")) {
      const f = Bun.file(path);
      if (await f.exists()) return new Response(f, { headers: { "Cache-Control": "no-cache" } });
    }
    return new Response("Not found", { status: 404 });
  }

  // --- every response: CSRF / content-type checks and security headers ---

  type Handler = (req: BunRequest, server: Server) => Response | Promise<Response>;

  /**
   * Wraps one route handler. State-changing requests must come from the app's own origin (the
   * bearer-token processing API is exempt: no cookie, no browser), and JSON API routes only take
   * JSON bodies (multipart only for uploads).
   */
  function guard(path: string, handler: Handler): Handler {
    const isApi = path.startsWith("/api/");
    const exempt = path.startsWith("/api/processing/");
    return async (req, server) => {
      let res: Response;
      const csrf = exempt ? null : csrfViolation(req, new URL(baseUrl(req)).origin);
      const type = exempt || !isApi ? null : contentTypeViolation(req, path === "/api/folder");
      if (csrf) res = json({ error: csrf }, 403);
      else if (type) res = json({ error: type }, 415);
      else res = await handler(req, server);
      return withSecurityHeaders(res, isHttps(req));
    };
  }

  const guarded = Object.fromEntries(
    Object.entries(routes).map(([path, value]) => [
      path,
      typeof value === "function"
        ? guard(path, value as Handler)
        : Object.fromEntries(Object.entries(value).map(([method, h]) => [method, guard(path, h as Handler)])),
    ]),
  ) as unknown as typeof routes;

  const securedFallback = async (req: Request) => withSecurityHeaders(await fallback(req), isHttps(req));

  return { routes: guarded, fetch: securedFallback, notifier, files };
}
