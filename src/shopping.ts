/**
 * Shopping list: a shared catalogue of items (each in one shop section, with a default quantity),
 * the current list, and route plans (the order of the sections in a given shop).
 * Sections are edited from the app (table shop_sections); these are the ones a new family starts with.
 */
export const DEFAULT_SECTIONS: [key: string, emoji: string, name: string][] = [
  ["fruits", "🥕", "Fruits & légumes"],
  ["boulangerie", "🥖", "Boulangerie"],
  ["boucherie", "🥩", "Boucherie & poissonnerie"],
  ["cremerie", "🧀", "Crèmerie & œufs"],
  ["frais", "🥓", "Traiteur & frais"],
  ["epicerie_salee", "🥫", "Épicerie salée"],
  ["epicerie_sucree", "🍫", "Épicerie sucrée"],
  ["petit_dej", "🥣", "Petit-déjeuner"],
  ["surgeles", "🧊", "Surgelés"],
  ["boissons", "🧃", "Boissons"],
  ["hygiene", "🧴", "Hygiène & beauté"],
  ["entretien", "🧽", "Entretien & maison"],
  ["bebe", "🍼", "Bébé"],
  ["animaux", "🐾", "Animaux"],
  ["autres", "📦", "Autres"],
];

export type ShopSection = { key: string; emoji: string; name: string; position: number };

/**
 * A route is the full list of sections, each once, in walking order: unknown ones are an error,
 * missing ones are appended in the usual order.
 */
export function parseRoute(order: unknown, keys: string[]): string[] {
  if (!Array.isArray(order) || order.some((s) => !keys.includes(s))) throw new Error("Rayons inconnus dans le parcours");
  return normalizeRoute(order as string[], keys);
}

/** A saved route after sections were added or removed: drop the gone ones, append the new ones. */
export function normalizeRoute(order: string[], keys: string[]): string[] {
  const seen = [...new Set(order.filter((s) => keys.includes(s)))];
  return [...seen, ...keys.filter((s) => !seen.includes(s))];
}

export type SectionEdit = { key: string | null; emoji: string; name: string };

/**
 * The full, ordered list of sections from the editor. Existing ones keep their key (items point to it),
 * new ones have none. `move` sends the items of each removed section to a kept one.
 */
export function parseSectionEdits(input: unknown, existing: string[]): SectionEdit[] {
  if (!Array.isArray(input) || !input.length) throw new Error("Il faut au moins un rayon");
  if (input.length > 50) throw new Error("50 rayons au maximum");
  const seen = new Set<string>();
  return input.map((s) => {
    if (!s || typeof s !== "object") throw new Error("Rayon invalide");
    const { key, emoji, name } = s as Record<string, unknown>;
    if (key !== null && key !== undefined) {
      if (typeof key !== "string" || !existing.includes(key)) throw new Error("Rayon inconnu");
      if (seen.has(key)) throw new Error("Rayon en double");
      seen.add(key);
    }
    const n = typeof name === "string" ? name.trim() : "";
    if (!n) throw new Error("Chaque rayon a besoin d'un nom");
    if (n.length > 40) throw new Error("Nom de rayon trop long (40 caractères max)");
    const e = typeof emoji === "string" ? emoji.trim().replace(/\s+/g, "") : "";
    if (e.length > 16 || [...new Intl.Segmenter().segment(e)].length > 1) throw new Error("Un seul emoji par rayon");
    return { key: (key as string | null) ?? null, emoji: e || "📦", name: n };
  });
}

/** A quantity like 1, 2.5 or 500; 1 when empty. */
export function parseQty(v: unknown): number {
  if (v === undefined || v === null || v === "") return 1;
  const n = typeof v === "string" ? Number(v.replace(",", ".")) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || n > 10000) throw new Error("Quantité invalide");
  return Math.round(n * 100) / 100;
}
