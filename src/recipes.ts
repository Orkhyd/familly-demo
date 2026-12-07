/**
 * The recipe format: what /recette (Claude Code) sends for each processed submission, and what the
 * app shows. Everything is metric; ingredient names are canonical (singular, lower case) for search.
 */

export type Ingredient = {
  qty: number | null; // null for "du sel", "un peu de"
  qty_max: number | null; // ranges: 2 to 3 eggs
  unit: string | null; // "g", "ml", "c. à soupe"… null for a count (3 œufs)
  name: string; // canonical, for search: "aubergine"
  label: string; // as shown: "aubergines moyennes"
  note: string | null; // "coupées en dés"
  scalable: boolean; // false for "1 pincée de sel"
  handwritten: boolean; // a hand-written change on the original, shown in a handwriting font
};

/** The big sections of the book; each recipe is in exactly one. Labels and emoji live in the front end. */
export const RECIPE_CATEGORIES = ["bredele", "desserts", "viandes", "poissons", "legumes", "entrees", "apero", "pains", "sauces", "boissons", "autres"] as const;
export type RecipeCategory = (typeof RECIPE_CATEGORIES)[number];

export type Recipe = {
  title: string;
  category: RecipeCategory;
  description: string | null;
  servings: number;
  servings_label: string; // "personnes", "parts", "biscuits"
  prep_minutes: number | null;
  cook_minutes: number | null;
  rest_minutes: number | null;
  tags: string[];
  source: string | null; // "Carnet de Mamie", "Livre X p. 12"
  ingredient_groups: { name: string | null; items: Ingredient[] }[];
  steps: { group: string | null; text: string; handwritten: boolean }[];
  tips: string | null;
};

/** Units that must have been converted to metric before a recipe is accepted. */
const IMPERIAL = /\b(cups?|oz|ounces?|onces?|lbs?|pounds?|tbsp|tsp|tablespoons?|teaspoons?|fl\.? ?oz|pints?|quarts?|gallons?|sticks?|inch(es)?|pouces?)\b|°\s?F\b/i;

export class RecipeError extends Error {}

const text = (v: unknown, field: string, max: number, required = false): string | null => {
  if (v === undefined || v === null || v === "") {
    if (required) throw new RecipeError(`${field} : obligatoire`);
    return null;
  }
  if (typeof v !== "string") throw new RecipeError(`${field} : texte attendu`);
  const s = v.trim();
  if (s.length > max) throw new RecipeError(`${field} : trop long (${max} caractères max)`);
  if (required && !s) throw new RecipeError(`${field} : obligatoire`);
  return s || null;
};

const num = (v: unknown, field: string, { min = 0, max = 100000, int = false } = {}): number | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) {
    throw new RecipeError(`${field} : nombre invalide`);
  }
  return v;
};

const metricOnly = (s: string | null, field: string) => {
  if (s && IMPERIAL.test(s)) throw new RecipeError(`${field} : unité non métrique (« ${s.match(IMPERIAL)![0]} »), convertir en g, ml ou °C`);
  return s;
};

/** Validates and normalizes a recipe; throws RecipeError with a message meant for /recette to fix it. */
export function parseRecipe(input: unknown): Recipe {
  if (!input || typeof input !== "object") throw new RecipeError("Objet recette attendu");
  const r = input as Record<string, unknown>;
  const groups = r.ingredient_groups;
  if (!Array.isArray(groups) || !groups.length || groups.length > 20) throw new RecipeError("ingredient_groups : 1 à 20 groupes");
  const steps = r.steps;
  if (!Array.isArray(steps) || !steps.length || steps.length > 80) throw new RecipeError("steps : 1 à 80 étapes");
  const tags = r.tags ?? [];
  if (!Array.isArray(tags) || tags.length > 8) throw new RecipeError("tags : 8 maximum");

  const category = r.category ?? "autres";
  if (!RECIPE_CATEGORIES.includes(category as RecipeCategory)) {
    throw new RecipeError(`category : une valeur parmi ${RECIPE_CATEGORIES.join(", ")}`);
  }
  return {
    title: text(r.title, "title", 120, true)!,
    category: category as RecipeCategory,
    description: text(r.description, "description", 600),
    servings: num(r.servings, "servings", { min: 1, max: 200, int: true }) ?? 4,
    servings_label: text(r.servings_label, "servings_label", 30) ?? "personnes",
    prep_minutes: num(r.prep_minutes, "prep_minutes", { max: 10000, int: true }),
    cook_minutes: num(r.cook_minutes, "cook_minutes", { max: 10000, int: true }),
    rest_minutes: num(r.rest_minutes, "rest_minutes", { max: 100000, int: true }),
    tags: tags.map((t, i) => text(t, `tags[${i}]`, 30, true)!.toLowerCase()),
    source: text(r.source, "source", 200),
    ingredient_groups: groups.map((g: Record<string, unknown>, gi) => {
      const items = g?.items;
      if (!Array.isArray(items) || !items.length || items.length > 60) throw new RecipeError(`ingredient_groups[${gi}].items : 1 à 60 ingrédients`);
      return {
        name: text(g.name, `ingredient_groups[${gi}].name`, 80),
        items: items.map((it: Record<string, unknown>, ii) => {
          const f = `ingredient_groups[${gi}].items[${ii}]`;
          if (!it || typeof it !== "object") throw new RecipeError(`${f} : objet attendu`);
          const qty = num(it.qty, `${f}.qty`);
          const qtyMax = num(it.qty_max, `${f}.qty_max`);
          if (qtyMax !== null && (qty === null || qtyMax < qty)) throw new RecipeError(`${f}.qty_max : doit être ≥ qty`);
          return {
            qty,
            qty_max: qtyMax,
            unit: metricOnly(text(it.unit, `${f}.unit`, 20), `${f}.unit`),
            name: text(it.name, `${f}.name`, 60, true)!.toLowerCase(),
            label: metricOnly(text(it.label, `${f}.label`, 120, true), `${f}.label`)!,
            note: metricOnly(text(it.note, `${f}.note`, 200), `${f}.note`),
            scalable: it.scalable !== false && qty !== null,
            handwritten: it.handwritten === true,
          };
        }),
      };
    }),
    steps: steps.map((s: Record<string, unknown>, i) => ({
      group: text(s?.group, `steps[${i}].group`, 80),
      text: metricOnly(text(s?.text, `steps[${i}].text`, 2000, true), `steps[${i}].text`)!,
      handwritten: s?.handwritten === true,
    })),
    tips: metricOnly(text(r.tips, "tips", 2000), "tips"),
  };
}
