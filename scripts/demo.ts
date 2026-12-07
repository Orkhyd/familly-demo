/**
 * Local development data: a made-up family, a few ideas and events, and folders with
 * sample photos and a PDF. Everything goes to data-dev/ (ignored by git), never to the real data.
 *
 *   bun run demo            fills data-dev/ if it's empty, then prints the login links
 *   bun run demo --reset    starts again from scratch
 *   bun run dev             runs the app on data-dev/ with auto-reload
 */
import { Resvg } from "@resvg/resvg-js";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dir, "..", "data-dev");
if (process.argv.includes("--reset") && existsSync(DIR)) rmSync(DIR, { recursive: true });
process.env.DATA_DIR = DIR;

const { openDb } = await import("../src/db.ts");
const { seedDemo } = await import("../demo/seed.ts");
const { createFileStore } = await import("../src/files.ts");

const db = openDb();
const store = createFileStore(db, join(DIR, "files"));
const BASE = process.env.BASE_URL ?? "http://localhost:3000";

if (!db.query("SELECT 1 FROM users").get()) {
  seedDemo(db, await Bun.password.hash("demo"));
  const id = (email: string) => db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(email)!.id;
  const lea = id("lea@example.fr");
  const hugo = id("hugo@example.fr");
  const helene = id("helene@example.fr");

  // A sample "photo": a coloured landscape, as PNG, with a JPEG-less thumbnail (the app falls back to the original).
  const photo = (sky: string, hill: string, sun: string) =>
    new Resvg(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200"><rect width="1600" height="1200" fill="${sky}"/>
       <circle cx="1200" cy="320" r="150" fill="${sun}"/><path d="M0 900 Q 400 600 800 850 T 1600 800 V1200 H0Z" fill="${hill}"/>
       <path d="M0 1050 Q 500 900 1000 1000 T 1600 980 V1200 H0Z" fill="#17120e" opacity=".25"/></svg>`,
    ).render().asPng().slice();
  // The smallest valid PDF, to have a "ticket" in a folder.
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/MediaBox[0 0 300 144]/Parent 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`;

  const idea = db.query<{ id: number }, []>("SELECT id FROM ideas WHERE title = 'Sortie accrobranche'").get()!.id;
  const add = async (data: Uint8Array<ArrayBuffer> | string, name: string, type: string, by: number, target: { idea_id?: number; event_id?: number }) =>
    store.save(new File([data], name, { type }), null, { idea_id: target.idea_id ?? null, event_id: target.event_id ?? null, width: 1600, height: 1200, uploaded_by: by });
  await add(photo("#8ec5ff", "#16a34a", "#ffd23f"), "lac.png", "image/png", lea, { idea_id: idea });
  await add(photo("#ffb38a", "#7c3aed", "#fff4e0"), "coucher-de-soleil.png", "image/png", hugo, { idea_id: idea });
  await add(pdf, "Réservation gîte.pdf", "application/pdf", lea, { idea_id: idea });

  const event = db.query<{ id: number }, []>("SELECT id FROM events WHERE title = 'Repas de famille chez Mamie Jo'").get()!.id;
  for (const [i, colors] of [["#fff4e0", "#ea580c", "#e11d48"], ["#ffd23f", "#0d9488", "#fff"], ["#d9c9ff", "#2563eb", "#ff8fc7"]].entries()) {
    await add(photo(...(colors as [string, string, string])), `repas-${i + 1}.png`, "image/png", hugo, { event_id: event });
  }
  const queued = db
    .query<{ id: number }, [number]>("INSERT INTO recipe_queue (title, note, submitted_by) VALUES ('Cookies de tante Sue', 'Recette américaine, à mettre en grammes', ?) RETURNING id")
    .get(helene)!.id;
  const card = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1100"><rect width="900" height="1100" fill="#fdf6e3"/>
     <g font-family="DejaVu Serif, serif" fill="#2b2118">
       <text x="60" y="110" font-size="56" font-weight="bold">Aunt Sue's Cookies</text>
       <text x="60" y="170" font-size="30">Makes about 24 cookies</text>
       ${["1 cup butter, softened", "3/4 cup brown sugar", "1/2 cup white sugar", "2 eggs", "1 tsp vanilla", "2 1/4 cups flour", "1 tsp baking soda", "1/2 tsp salt", "2 cups chocolate chips"].map((l, i) => `<text x="80" y="${260 + i * 52}" font-size="32">• ${l}</text>`).join("")}
       <text x="60" y="790" font-size="30">Cream butter and sugars. Beat in eggs and vanilla.</text>
       <text x="60" y="840" font-size="30">Mix in flour, soda and salt, then the chips.</text>
       <text x="60" y="890" font-size="30">Bake at 375°F for 10 minutes.</text>
     </g></svg>`,
  ).render().asPng().slice();
  await store.save(new File([card], "cookies.png", { type: "image/png" }), null, { idea_id: null, event_id: null, queue_id: queued, width: 900, height: 1100, uploaded_by: helene });

  console.log("Demo data created in data-dev/ (password for everyone: demo)\n");
}

for (const u of db.query<{ name: string; login_token: string; is_admin: number }, []>("SELECT name, login_token, is_admin FROM users ORDER BY id").all()) {
  console.log(`${u.name.padEnd(8)} ${BASE}/l/${u.login_token}${u.is_admin ? "   (admin)" : ""}`);
}
