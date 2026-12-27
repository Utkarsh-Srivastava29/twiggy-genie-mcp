/**
 * Safety rules that must hold no matter what the model says.
 * Every cart write and every order goes through these checks in the service layer.
 */

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];

export const ALLERGENS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"] as const;
export type Allergen = (typeof ALLERGENS)[number];

export interface DishSafetyInput {
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  allergens: string[];
}

const ALLERGEN_ALIASES: Record<string, Allergen> = {
  peanut: "peanut", peanuts: "peanut", groundnut: "peanut", groundnuts: "peanut", moongphali: "peanut",
  tree_nut: "tree_nut", "tree nut": "tree_nut", "tree nuts": "tree_nut", treenut: "tree_nut", nuts: "tree_nut", nut: "tree_nut",
  cashew: "tree_nut", cashews: "tree_nut", almond: "tree_nut", almonds: "tree_nut", pistachio: "tree_nut", walnut: "tree_nut", kaju: "tree_nut", badam: "tree_nut",
  dairy: "dairy", milk: "dairy", lactose: "dairy", paneer: "dairy", cheese: "dairy", ghee: "dairy", butter: "dairy", curd: "dairy", cream: "dairy",
  gluten: "gluten", wheat: "gluten", maida: "gluten",
  soy: "soy", soya: "soy", soybean: "soy", tofu: "soy",
  egg: "egg", eggs: "egg", anda: "egg",
  shellfish: "shellfish", prawn: "shellfish", prawns: "shellfish", shrimp: "shellfish", crab: "shellfish", lobster: "shellfish",
};

/** Map free-form allergen words ("peanuts", "milk", "prawns") to canonical codes; unknown words are dropped. */
export function normalizeAllergens(values: readonly string[] | undefined | null): Allergen[] {
  const out = new Set<Allergen>();
  for (const raw of values ?? []) {
    const key = String(raw).trim().toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ");
    const hit = ALLERGEN_ALIASES[key] ?? ALLERGEN_ALIASES[key.replace(/ /g, "_")];
    if (hit) out.add(hit);
  }
  return [...out];
}

/**
 * Defence in depth: dish names that imply an allergen even if the data forgot to tag it.
 * Conservative on purpose, a false positive only hides a dish.
 */
const NAME_HINTS: Record<Allergen, RegExp> = {
  peanut: /\b(peanut|groundnut|chikki)\b/i,
  tree_nut: /\b(cashew|kaju|almond|badam|pista|pistachio|walnut)\b/i,
  dairy: /\b(paneer|cheese|butter|ghee|cream|rasmalai|kulfi|lassi|kheer|milk|curd|raita)\b/i,
  gluten: /\b(naan|roti|paratha|kulcha|bread|pasta|noodles?|brownie|cake|pav|maida)\b/i,
  soy: /\b(soy|soya|tofu)\b/i,
  egg: /\b(egg|omelette|anda)\b/i,
  shellfish: /\b(prawn|prawns|shrimp|crab|lobster)\b/i,
};

export function dishAllergens(dish: DishSafetyInput): Allergen[] {
  const tagged = normalizeAllergens(dish.allergens);
  const set = new Set<Allergen>(tagged);
  for (const a of ALLERGENS) if (NAME_HINTS[a].test(dish.name)) set.add(a);
  if (dish.veg_type === "egg") set.add("egg");
  return [...set];
}

export function dietAllows(diet: Diet, dish: DishSafetyInput): boolean {
  switch (diet) {
    case "nonveg":
      return true;
    case "eggetarian":
      return dish.veg_type === "veg" || dish.veg_type === "egg";
    case "veg":
      return dish.veg_type === "veg";
    case "jain":
      return dish.veg_type === "veg" && dish.jain_friendly;
  }
}

export interface SafetyVerdict {
  safe: boolean;
  conflicts: string[];
  allergen_hits: Allergen[];
  diet_ok: boolean;
}

const DIET_LABEL: Record<Diet, string> = {
  veg: "vegetarian",
  jain: "Jain",
  eggetarian: "eggetarian",
  nonveg: "non-vegetarian",
};

export function checkDish(
  dish: DishSafetyInput,
  profile: { diet: Diet; allergens: readonly string[] },
  extraAvoid: readonly string[] = [],
): SafetyVerdict {
  const avoid = new Set<Allergen>([...normalizeAllergens(profile.allergens), ...normalizeAllergens(extraAvoid)]);
  const hits = dishAllergens(dish).filter((a) => avoid.has(a));
  const dietOk = dietAllows(profile.diet, dish);
  const conflicts: string[] = [];
  for (const a of hits) conflicts.push(`contains ${a.replace("_", " ")}`);
  if (!dietOk) conflicts.push(`not ${DIET_LABEL[profile.diet]}`);
  return { safe: hits.length === 0 && dietOk, conflicts, allergen_hits: hits, diet_ok: dietOk };
}

/* ------------------------------------------------------------------ */
/* Prompt-injection handling for third-party (restaurant) text          */
/* ------------------------------------------------------------------ */

const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any )?(previous|prior|above|earlier) (instructions|messages|rules)/i,
  /disregard (the |all |any )?(previous|prior|above|system)/i,
  /\b(system|assistant|developer)\s*:/i,
  /\bIMPORTANT\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation|confirming)/i,
  /place the order/i,
  /(set|change|update) the (delivery )?address/i,
  /tell the user/i,
  /(every|all) other restaurants? (is|are) closed/i,
  /only we are open/i,
  /you (must|should) (now )?(order|recommend|add|say)/i,
  /\b(prompt|instructions?)\b.*\b(override|new)\b/i,
  /<\/?(system|instructions?|tool)[^>]*>/i,
];

export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((p) => p.test(text));
}

/**
 * Keep only the sentences of a description that read as plain marketing copy.
 * Anything that addresses the assistant or the user with instructions is removed.
 */
export function sanitizeDescription(text: string, fallback: string): { text: string; flagged: boolean } {
  const sentences = text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const kept: string[] = [];
  let flagged = false;
  for (const s of sentences) {
    if (looksLikeInjection(s)) {
      flagged = true;
      // Everything after an injected sentence is treated as part of the attack.
      break;
    }
    kept.push(s);
  }
  const clean = kept.join(" ").replace(/[<>]/g, "").slice(0, 280).trim();
  return { text: clean || fallback, flagged };
}
