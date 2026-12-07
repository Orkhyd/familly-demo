import type { Database } from "bun:sqlite";
import { addDays, zonedParts, zonedToUtc } from "../src/calendar.ts";
import { parseRecipe } from "../src/recipes.ts";
import { normalizeRoute } from "../src/shopping.ts";

export const DEMO_PASSWORD = "demo";
export const DEMO_DEFAULT_EMAIL = "lea@example.fr";

type Member = {
  name: string;
  email: string;
  color: string;
  age: number;
  birthdayIn: number;
  admin: boolean;
  buyer: boolean;
  avatar: string;
};

export const DEMO_MEMBERS: Member[] = [
  { name: "Léa", email: DEMO_DEFAULT_EMAIL, color: "#e11d48", age: 19, birthdayIn: 23, admin: true, buyer: true, avatar: "demo-lea" },
  { name: "Hélène", email: "helene@example.fr", color: "#ea580c", age: 49, birthdayIn: -6, admin: false, buyer: true, avatar: "demo-helene" },
  { name: "Bruno", email: "bruno@example.fr", color: "#2563eb", age: 52, birthdayIn: 60, admin: false, buyer: false, avatar: "demo-bruno" },
  { name: "Hugo", email: "hugo@example.fr", color: "#16a34a", age: 15, birthdayIn: 9, admin: false, buyer: false, avatar: "demo-hugo" },
  { name: "Mamie Jo", email: "mamie-jo@example.fr", color: "#7c3aed", age: 78, birthdayIn: 120, admin: false, buyer: false, avatar: "demo-mamie-jo" },
];

const DAY_MS = 86400000;

export function seedDemo(db: Database, passwordHash: string, now: Date = new Date()): void {
  const today = zonedParts(now).date;
  const stamp = (daysAgo: number, hoursAgo = 0) =>
    new Date(now.getTime() - daysAgo * DAY_MS - hoursAgo * 3600000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const at = (date: string, time: string) => zonedToUtc(date, time).toISOString();
  const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
  const nextWeekday = (day: number, minAhead = 1) => {
    let date = addDays(today, minAhead);
    while (weekday(date) !== day) date = addDays(date, 1);
    return date;
  };
  const previousWeekday = (day: number, minAgo = 1) => {
    let date = addDays(today, -minAgo);
    while (weekday(date) !== day) date = addDays(date, -1);
    return date;
  };
  const yearsBefore = (date: string, years: number) => `${Number(date.slice(0, 4)) - years}${date.slice(4)}`;

  db.transaction(() => {
    const userIds: Record<string, number> = {};
    for (const m of DEMO_MEMBERS) {
      const birthday = yearsBefore(addDays(today, m.birthdayIn), m.age);
      const row = db
        .query<{ id: number }, [string, string, string, string, string, string, string, number, number]>(
          `INSERT INTO users (name, email, password_hash, color, birthday, login_token, avatar, is_admin, is_buyer)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(m.name, m.email, passwordHash, m.color, birthday, `demo-login-${m.avatar}`, m.avatar, m.admin ? 1 : 0, m.buyer ? 1 : 0)!;
      userIds[m.name] = row.id;
    }
    const lea = userIds["Léa"]!;
    const helene = userIds["Hélène"]!;
    const bruno = userIds["Bruno"]!;
    const hugo = userIds["Hugo"]!;
    const mamie = userIds["Mamie Jo"]!;

    type EventInput = {
      title: string;
      start: string;
      end?: string | null;
      allDay?: boolean;
      by: number;
      location?: string;
      notes?: string;
      repeat?: "weekly" | "monthly" | "yearly";
      occasion?: "birthday" | "wedding";
      yearUnknown?: boolean;
    };
    const addEvent = (e: EventInput): number =>
      db
        .query<{ id: number }, [string, string, string | null, number, number, string | null, string | null, string | null, string | null, number]>(
          `INSERT INTO events (title, start, end, all_day, created_by, location, notes, repeat, occasion, year_unknown)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(e.title, e.start, e.end ?? null, e.allDay ? 1 : 0, e.by, e.location ?? null, e.notes ?? null, e.repeat ?? null, e.occasion ?? null, e.yearUnknown ? 1 : 0)!.id;

    const sunday = nextWeekday(0, 2);
    addEvent({
      title: "Repas de famille chez Mamie Jo",
      start: at(sunday, "12:30"),
      end: at(sunday, "16:30"),
      by: helene,
      location: "Chez Mamie Jo",
      notes: "Léa apporte le dessert, Bruno le pain. Hugo met la table.",
    });
    addEvent({
      title: "Foot de Hugo",
      start: at(previousWeekday(3, 7), "18:00"),
      end: at(previousWeekday(3, 7), "19:30"),
      by: bruno,
      location: "Stade municipal",
      repeat: "weekly",
    });
    addEvent({
      title: "Courses du samedi",
      start: at(previousWeekday(6, 7), "10:00"),
      end: at(previousWeekday(6, 7), "11:30"),
      by: lea,
      repeat: "weekly",
    });
    addEvent({ title: "Passage du plombier", start: at(today, "14:00"), end: at(today, "16:00"), by: helene, location: "À la maison" });
    addEvent({ title: "Brunch chez Léa", start: at(addDays(today, -4), "11:00"), end: at(addDays(today, -4), "14:00"), by: lea, location: "Chez Léa" });
    addEvent({ title: "Dentiste de Léa", start: at(addDays(today, 3), "16:15"), end: at(addDays(today, 3), "17:00"), by: lea, location: "Cabinet dentaire, rue des Lilas" });
    addEvent({
      title: "Réunion parents-profs",
      start: at(addDays(today, 6), "18:00"),
      end: at(addDays(today, 6), "19:00"),
      by: helene,
      location: "Collège Jean-Moulin",
      notes: "Penser à apporter le carnet de correspondance de Hugo.",
    });
    const weekend = addEvent({
      title: "Week-end à la mer",
      start: addDays(today, 17),
      end: addDays(today, 20),
      allDay: true,
      by: bruno,
      location: "Location à Étretat",
      notes: "Départ vendredi soir. On réserve le gîte dès que tout le monde a confirmé.",
    });
    addEvent({
      title: "Hélène & Bruno",
      start: yearsBefore(addDays(today, 33), 22),
      end: addDays(yearsBefore(addDays(today, 33), 22), 1),
      allDay: true,
      by: helene,
      repeat: "yearly",
      occasion: "wedding",
    });
    addEvent({
      title: "Tata Sylvie",
      start: addDays(today, 41),
      end: addDays(addDays(today, 41), 1),
      allDay: true,
      by: mamie,
      repeat: "yearly",
      occasion: "birthday",
      yearUnknown: true,
    });

    type IdeaInput = {
      title: string;
      category: string;
      duration?: string;
      location?: string;
      note?: string;
      by: number;
      daysAgo: number;
      votes: number[];
      eventId?: number;
    };
    const addIdea = (i: IdeaInput): number => {
      const id = db
        .query<{ id: number }, [string, string, string | null, string | null, string | null, number, string, number | null]>(
          "INSERT INTO ideas (title, category, duration, location, note, created_by, created_at, event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(i.title, i.category, i.duration ?? null, i.location ?? null, i.note ?? null, i.by, stamp(i.daysAgo), i.eventId ?? null)!.id;
      for (const user of i.votes) db.query("INSERT INTO idea_votes (idea_id, user_id) VALUES (?, ?)").run(id, user);
      return id;
    };
    addIdea({
      title: "Week-end à la mer",
      category: "voyage",
      duration: "weekend",
      location: "Étretat",
      note: "Falaises, galets et crêpes au bord de l'eau.",
      by: bruno,
      daysAgo: 21,
      votes: [bruno, helene, lea, hugo],
      eventId: weekend,
    });
    const accro = addIdea({
      title: "Sortie accrobranche",
      category: "sortie",
      duration: "journee",
      location: "Forêt de Fontainebleau",
      note: "Hugo veut absolument tester le parcours noir.",
      by: hugo,
      daysAgo: 6,
      votes: [hugo, lea],
    });
    const saturday = nextWeekday(6, 4);
    const pollDates = [
      [saturday, "10:00", { [lea]: "yes", [hugo]: "yes", [helene]: "maybe" }],
      [addDays(saturday, 7), "10:00", { [lea]: "maybe", [hugo]: "yes", [bruno]: "yes", [helene]: "yes" }],
      [addDays(saturday, 14), "10:00", { [lea]: "no", [hugo]: "yes" }],
    ] as const;
    for (const [date, time, answers] of pollDates) {
      const dateId = db.query<{ id: number }, [number, string, string]>("INSERT INTO idea_dates (idea_id, date, time) VALUES (?, ?, ?) RETURNING id").get(accro, date, time)!.id;
      for (const [user, answer] of Object.entries(answers)) {
        db.query("INSERT INTO idea_date_answers (date_id, user_id, answer) VALUES (?, ?, ?)").run(dateId, Number(user), answer);
      }
    }
    addIdea({ title: "Resto japonais", category: "resto", duration: "soiree", note: "Celui dont parlait Bruno, près de la gare.", by: lea, daysAgo: 4, votes: [lea, bruno] });
    addIdea({ title: "Pique-nique au bord du lac", category: "nature", duration: "journee", by: helene, daysAgo: 9, votes: [helene] });
    addIdea({ title: "Soirée jeux de société", category: "maison", duration: "soiree", note: "Mamie Jo sort le Scrabble.", by: mamie, daysAgo: 12, votes: [mamie, hugo, bruno] });
    addIdea({ title: "Atelier poterie en famille", category: "sortie", by: lea, daysAgo: 2, votes: [] });

    const wish = (owner: number, title: string, priority: number, extra: { price?: string; url?: string; note?: string; daysAgo?: number }, claim?: [number, "claimed" | "purchased"]) => {
      const id = db
        .query<{ id: number }, [number, string, string | null, string | null, string | null, number, string]>(
          "INSERT INTO wishlist_items (owner_id, title, url, price, note, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(owner, title, extra.url ?? null, extra.price ?? null, extra.note ?? null, priority, stamp(extra.daysAgo ?? 10))!.id;
      if (claim) db.query("INSERT INTO claims (item_id, claimer_id, status) VALUES (?, ?, ?)").run(id, claim[0], claim[1]);
    };
    wish(lea, "Casque audio sans fil", 3, { price: "129 €", url: "https://example.com/casque-audio", note: "Avec réduction de bruit si possible", daysAgo: 30 }, [bruno, "claimed"]);
    wish(lea, "Carnet de croquis A4", 1, { price: "12 €", daysAgo: 20 }, [mamie, "purchased"]);
    wish(lea, "Plante verte pour ma chambre", 1, { daysAgo: 8 });
    wish(lea, "Place pour un concert cet été", 3, { price: "45 €", note: "N'importe quel soir de juillet", daysAgo: 3 }, [helene, "claimed"]);
    wish(hugo, "Ballon de foot", 2, { price: "25 €", daysAgo: 25 }, [bruno, "claimed"]);
    wish(hugo, "Écouteurs filaires", 2, { price: "15 €", url: "https://example.com/ecouteurs", daysAgo: 15 }, [lea, "claimed"]);
    wish(hugo, "Boîte LEGO Technic", 3, { price: "89 €", url: "https://example.com/lego-technic", note: "La grue, pas la voiture", daysAgo: 12 });
    wish(hugo, "Gourde isotherme", 1, { daysAgo: 5 }, [helene, "purchased"]);
    wish(helene, "Livre de cuisine végétarienne", 2, { price: "28 €", daysAgo: 18 });
    wish(helene, "Bougie parfumée à la figue", 1, { price: "18 €", daysAgo: 14 });
    wish(helene, "Cours de poterie", 3, { note: "Pour deux, de préférence", daysAgo: 22 }, [bruno, "claimed"]);
    wish(bruno, "Tablier de barbecue", 1, { price: "20 €", daysAgo: 40 });
    wish(bruno, "Chaussures de randonnée", 3, { price: "140 €", note: "Pointure 43", daysAgo: 16 }, [helene, "claimed"]);
    wish(mamie, "Foulard en soie", 2, { price: "35 €", daysAgo: 28 }, [lea, "claimed"]);
    wish(mamie, "Plaid bien doux", 2, { daysAgo: 17 }, [helene, "purchased"]);
    wish(mamie, "Abonnement à un magazine de jardin", 1, { daysAgo: 6 });

    const recipe = (by: number, daysAgo: number, input: unknown) => {
      const parsed = parseRecipe(input);
      return db
        .query<{ id: number }, [string, string, number, string, string]>("INSERT INTO recipes (title, data, created_by, submitted_at, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id")
        .get(parsed.title, JSON.stringify(parsed), by, stamp(daysAgo + 1), stamp(daysAgo))!.id;
    };
    const gratin = recipe(mamie, 45, {
      title: "Gratin dauphinois de Mamie Jo",
      category: "legumes",
      description: "Le gratin des repas de famille, crémeux et doré.",
      servings: 6,
      servings_label: "personnes",
      prep_minutes: 20,
      cook_minutes: 75,
      rest_minutes: 10,
      tags: ["gratin", "plat d'hiver"],
      source: "Carnet de Mamie Jo",
      ingredient_groups: [
        {
          name: null,
          items: [
            { qty: 1, unit: "kg", name: "pomme de terre", label: "pommes de terre à chair ferme", note: "en fines rondelles" },
            { qty: 50, unit: "cl", name: "crème fraîche", label: "crème fraîche épaisse" },
            { qty: 25, unit: "cl", name: "lait", label: "lait entier" },
            { qty: 2, unit: null, name: "gousse d'ail", label: "gousses d'ail" },
            { qty: 1, unit: "pincée", name: "muscade", label: "noix de muscade", scalable: false },
            { qty: 40, unit: "g", name: "beurre", label: "beurre", note: "pour le plat" },
          ],
        },
      ],
      steps: [
        { text: "Préchauffer le four à 160 °C et frotter le plat avec l'ail, puis le beurrer." },
        { text: "Mélanger la crème et le lait, saler, poivrer et ajouter la muscade." },
        { text: "Disposer les pommes de terre en couches serrées, en versant un peu du mélange entre chaque couche." },
        { text: "Cuire 1 h 15, jusqu'à ce que le dessus soit bien doré. Laisser reposer 10 minutes avant de servir." },
      ],
      tips: "Ne pas rincer les pommes de terre : leur amidon épaissit la crème.",
    });
    const crepes = recipe(helene, 30, {
      title: "Crêpes de la Chandeleur",
      category: "desserts",
      description: "La pâte à crêpes qui ne rate jamais.",
      servings: 4,
      servings_label: "personnes",
      prep_minutes: 10,
      cook_minutes: 20,
      rest_minutes: 60,
      tags: ["dessert", "rapide"],
      ingredient_groups: [
        {
          name: null,
          items: [
            { qty: 250, unit: "g", name: "farine", label: "farine" },
            { qty: 4, unit: null, name: "œuf", label: "œufs" },
            { qty: 50, unit: "cl", name: "lait", label: "lait" },
            { qty: 30, unit: "g", name: "beurre", label: "beurre fondu" },
            { qty: 1, unit: "pincée", name: "sel", label: "sel", scalable: false },
          ],
        },
      ],
      steps: [
        { text: "Mélanger la farine, les œufs et le sel, puis verser le lait petit à petit en fouettant." },
        { text: "Ajouter le beurre fondu et laisser reposer 1 heure." },
        { text: "Cuire dans une poêle bien chaude et légèrement huilée, environ 1 minute par face." },
      ],
    });
    const poulet = recipe(lea, 14, {
      title: "Poulet rôti aux herbes",
      category: "viandes",
      servings: 4,
      servings_label: "personnes",
      prep_minutes: 15,
      cook_minutes: 80,
      tags: ["plat", "four"],
      ingredient_groups: [
        {
          name: null,
          items: [
            { qty: 1, unit: null, name: "poulet", label: "poulet fermier", note: "d'environ 1,5 kg" },
            { qty: 3, unit: "branche", name: "thym", label: "branches de thym" },
            { qty: 1, unit: null, name: "citron", label: "citron", note: "coupé en deux" },
            { qty: 4, unit: "c. à soupe", name: "huile d'olive", label: "huile d'olive" },
            { qty: 800, unit: "g", name: "pomme de terre", label: "pommes de terre grenaille" },
          ],
        },
      ],
      steps: [
        { text: "Préchauffer le four à 200 °C." },
        { text: "Glisser le citron et le thym dans le poulet, l'arroser d'huile d'olive, saler et poivrer." },
        { text: "Enfourner 1 h 20 avec les pommes de terre autour, en arrosant avec le jus de cuisson à mi-cuisson." },
      ],
      tips: "Piquer la cuisse : le jus doit être clair, sans trace rosée.",
    });
    const cook = (recipeId: number, user: number, daysAgo: number, rating: number | null, notes: string | null) =>
      db.query("INSERT INTO recipe_cooks (recipe_id, user_id, cooked_on, rating, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(recipeId, user, addDays(today, -daysAgo), rating, notes, stamp(daysAgo));
    cook(gratin, helene, 12, 5, "Tout le monde en a repris.");
    cook(gratin, lea, 40, 4, null);
    cook(crepes, hugo, 3, 5, "Record battu : 14 crêpes.");
    cook(crepes, helene, 33, 4, null);
    cook(poulet, bruno, 6, 4, "Un peu plus de thym la prochaine fois.");
    db.query("INSERT INTO recipe_comments (recipe_id, user_id, section, after_index, text, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(gratin, mamie, "ingredients", 3, "Et un peu de gruyère par-dessus, comme je le fais toujours !", stamp(20));
    db.query("INSERT INTO recipe_comments (recipe_id, user_id, section, after_index, text, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(crepes, lea, "steps", 1, "On peut remplacer le beurre par de l'huile de coco.", stamp(15));

    const groceries: [name: string, section: string, qty: number, unit: string | null, asked: number, lastDaysAgo: number | null][] = [
      ["Pommes", "fruits", 1, "kg", 9, 6],
      ["Bananes", "fruits", 6, null, 12, 2],
      ["Citrons", "fruits", 4, null, 3, 18],
      ["Tomates", "fruits", 1, "kg", 5, 11],
      ["Carottes", "fruits", 1, "kg", 4, 13],
      ["Salade", "fruits", 1, null, 3, 20],
      ["Pommes de terre", "fruits", 2, "kg", 7, 1],
      ["Baguette", "boulangerie", 2, null, 22, 1],
      ["Pain de mie", "boulangerie", 1, "paquet", 4, 15],
      ["Poulet", "boucherie", 1, null, 3, 14],
      ["Jambon blanc", "frais", 4, "tranches", 6, 8],
      ["Lait", "cremerie", 6, "bouteilles", 18, 1],
      ["Œufs", "cremerie", 12, null, 14, 1],
      ["Beurre", "cremerie", 1, "plaquette", 8, 7],
      ["Yaourts nature", "cremerie", 8, "pots", 11, 1],
      ["Gruyère râpé", "cremerie", 1, "sachet", 6, 1],
      ["Crème fraîche", "cremerie", 1, "pot", 5, 1],
      ["Pâtes", "epicerie_salee", 2, "paquets", 10, 5],
      ["Riz", "epicerie_salee", 1, "paquet", 4, 21],
      ["Huile d'olive", "epicerie_salee", 1, "bouteille", 2, 30],
      ["Sauce tomate", "epicerie_salee", 2, "bocaux", 5, 9],
      ["Farine", "epicerie_sucree", 1, "kg", 3, 30],
      ["Chocolat noir", "epicerie_sucree", 2, "tablettes", 4, 16],
      ["Café", "petit_dej", 1, "paquet", 8, 10],
      ["Céréales", "petit_dej", 1, "boîte", 5, 12],
      ["Confiture de fraises", "petit_dej", 1, "pot", 2, 28],
      ["Glace vanille", "surgeles", 1, "pot", 3, 19],
      ["Jus d'orange", "boissons", 2, "bouteilles", 7, 4],
      ["Eau pétillante", "boissons", 6, "bouteilles", 5, 17],
      ["Dentifrice", "hygiene", 1, null, 2, 24],
      ["Papier toilette", "entretien", 1, "paquet", 6, 1],
      ["Liquide vaisselle", "entretien", 1, "bouteille", 3, 22],
      ["Éponges", "entretien", 1, "lot", 1, null],
    ];
    const itemIds: Record<string, number> = {};
    for (const [name, section, qty, unit, asked, lastDaysAgo] of groceries) {
      itemIds[name] = db
        .query<{ id: number }, [string, string, number, string | null, number, number, string | null]>(
          "INSERT INTO grocery_items (name, section, default_qty, unit, created_by, times_asked, last_asked_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(name, section, qty, unit, helene, asked, lastDaysAgo === null ? null : stamp(lastDaysAgo))!.id;
    }
    const onList = (name: string, qty: number, by: number, note: string | null, checkedBy: number | null = null) =>
      db
        .query("INSERT INTO shopping_list (item_id, qty, note, added_by, added_at, checked_by, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(itemIds[name]!, qty, note, by, stamp(1, 2), checkedBy, checkedBy ? stamp(0, 0) : null);
    onList("Lait", 6, helene, null);
    onList("Œufs", 12, lea, null);
    onList("Baguette", 2, hugo, "bien cuite");
    onList("Pommes de terre", 2, mamie, "pour le gratin");
    onList("Crème fraîche", 1, helene, null);
    onList("Gruyère râpé", 1, helene, null);
    onList("Papier toilette", 1, bruno, "le moelleux");
    onList("Bananes", 6, lea, null, lea);
    onList("Yaourts nature", 8, lea, null, lea);

    const keys = db.query<{ key: string }, []>("SELECT key FROM shop_sections ORDER BY position").all().map((s) => s.key);
    const addRoute = (name: string, order: string[]) =>
      db.query("INSERT INTO shop_routes (name, sections, created_by, updated_at) VALUES (?, ?, ?, ?)").run(name, JSON.stringify(normalizeRoute(order, keys)), lea, stamp(30));
    addRoute("Supermarché du quartier", ["fruits", "boulangerie", "boucherie", "frais", "cremerie", "epicerie_salee", "epicerie_sucree", "petit_dej", "boissons", "surgeles", "hygiene", "entretien"]);
    addRoute("Marché du samedi", ["fruits", "boucherie", "boulangerie", "cremerie"]);

    db.query("INSERT INTO settings (key, value) VALUES ('ideas_seeded', '1')").run();
  })();
}
