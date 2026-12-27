/**
 * Deterministic reading of a user message. Used by the policy layer (ask vs act, confirmations),
 * passed to the LLM as hints, and used directly by the offline planner.
 */
import { getDb } from "../db/index.js";
import { normalizeAllergens, type Allergen } from "../domain/guardrails.js";

export type IntentKind =
  | "order"
  | "quantity"
  | "swap"
  | "remove"
  | "pick"
  | "track"
  | "cancel"
  | "view_cart"
  | "clear_cart"
  | "usual"
  | "affirm"
  | "deny"
  | "greeting"
  | "help"
  | "unknown";

export interface ParsedIntent {
  kind: IntentKind;
  text: string;
  query?: string;
  cuisine?: string;
  restaurantName?: string;
  maxTotal?: number;
  maxEta?: number;
  minSpice?: number;
  maxSpice?: number;
  vegOnly?: boolean;
  light?: boolean;
  quantity?: number;
  pickIndex?: number;
  avoid: Allergen[];
  target?: string;
  modifier?: "less_spicy" | "more_spicy" | "cheaper" | "any";
  /** Words that make an ordering request actionable (dish, cuisine, attribute, restaurant...). */
  signals: string[];
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, a: 1, an: 1, single: 1, two: 2, couple: 2, pair: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12, fifteen: 15, twenty: 20,
  ek: 1, do: 2, teen: 3, char: 4, paanch: 5,
};

function toNumber(word: string | undefined): number | undefined {
  if (!word) return undefined;
  if (/^\d+$/.test(word)) return Number(word);
  return NUMBER_WORDS[word.toLowerCase()];
}

const CUISINES: [RegExp, string][] = [
  [/\bsouth indian\b|\bdosa|\bidli|\bvada\b|\bupma\b|\butthapam/, "South Indian"],
  [/\bnorth indian\b|\bpunjabi\b|\bdal makhani\b|\bthali\b/, "North Indian"],
  [/\bchinese\b|\bindo-?chinese\b|\bnoodles?\b|\bmanchurian\b|\bschezwan\b|\bhakka\b/, "Chinese"],
  [/\bbiryani/, "Biryani"],
  [/\bstreet food\b|\bchaat\b|\bpav\b|\bpuri\b|\bdabeli\b|\bkathi\b/, "Street Food"],
  [/\bhealthy\b|\bsalad\b|\bquinoa\b|\bmillet\b|\bkhichdi\b|\bbowl\b/, "Healthy"],
  [/\bseafood\b|\bfish\b|\bprawns?\b|\bcrab\b|\bcoastal\b/, "Seafood"],
  [/\bdesserts?\b|\bsweets?\b|\bmithai\b|\bgulab jamun\b|\brasmalai\b|\bbrownie\b|\bcustard\b/, "Desserts"],
];

let vocabulary: { phrases: string[]; words: Set<string> } | null = null;

/** Dish vocabulary built from the catalogue: "paneer biryani", "egg fried rice", and single words. */
function dishVocabulary() {
  if (vocabulary) return vocabulary;
  const names = getDb().prepare("SELECT DISTINCT name FROM dishes").all() as { name: string }[];
  const phrases = new Set<string>();
  const words = new Set<string>();
  const generic = new Set(["regular", "large", "combo", "special", "coastal", "the", "and", "with"]);
  for (const { name } of names) {
    const base = name.replace(/\(.*?\)/g, "").trim().toLowerCase();
    phrases.add(base);
    for (const w of base.split(/\s+/)) if (w.length > 2 && !generic.has(w)) words.add(w);
  }
  vocabulary = { phrases: [...phrases].sort((a, b) => b.length - a.length), words };
  return vocabulary;
}

const singular = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

export function isAffirmative(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[.!]+$/g, "");
  return /^(y|yes|yeah|yep|yup|ya|haan|han|ha|haan ji|ji|ok|okay|sure|confirm|confirmed|go ahead|do it|place it|place the order|place order|order it|sounds good|perfect|correct|yes please|yes,? place it.*|yes,? confirm.*|yes,? go ahead.*|confirm.*order.*|haan,? (kar do|order kar do|place kar do)|kar do)$/.test(t);
}

export function isNegative(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[.!]+$/g, "");
  return /^(n|no|nope|nah|not now|don'?t|do not|cancel|stop|wait|hold on|nahi|nahin|mat karo|never ?mind)\b/.test(t);
}

export function parseIntent(raw: string): ParsedIntent {
  const text = raw.trim();
  const t = ` ${text.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, " ")} `;
  const out: ParsedIntent = { kind: "unknown", text, avoid: [], signals: [] };

  /* ---------- allergens the user mentions in this message ---------- */
  const avoidRe = /\b(?:no|without|avoid|allergic to|allergy to|free of|skip)\s+((?:tree[- ]nuts?|[a-z]+)(?:\s*(?:,|and|or)\s*(?:tree[- ]nuts?|[a-z]+))*)/g;
  for (const m of t.matchAll(avoidRe)) {
    out.avoid.push(...normalizeAllergens(m[1].split(/\s*(?:,|and|or)\s*/)));
  }
  for (const m of t.matchAll(/\b([a-z]+(?:[- ]nut)?)[- ]free\b/g)) out.avoid.push(...normalizeAllergens([m[1]]));
  out.avoid = [...new Set(out.avoid)];

  /* ------------------------- money / time ------------------------- */
  const price = /(?:under|below|less than|within|upto|up to|max(?:imum)?|budget(?: of| is)?|not more than|cheaper than|around)\s*(?:rs\.?|₹|inr)?\s*(\d{2,6})\b/.exec(t)
    ?? /(?:rs\.?|₹|inr)\s*(\d{2,6})\b/.exec(t)
    ?? /\b(\d{2,6})\s*(?:rs|rupees|bucks|₹)\b/.exec(t);
  if (price) {
    out.maxTotal = Number(price[1]);
    out.signals.push("price");
  }
  const eta = /(?:in|within|under|less than|before)\s*(\d{1,3})\s*(?:min|mins|minutes)\b/.exec(t) ?? /\b(\d{1,3})\s*(?:min|mins|minutes)\b/.exec(t);
  if (eta) {
    out.maxEta = Number(eta[1]);
    out.signals.push("eta");
  } else if (/\b(quick|quickly|fast|asap|jaldi|hurry|urgent)\b/.test(t)) {
    out.maxEta = 35;
    out.signals.push("eta");
  }

  /* ----------------------------- spice ----------------------------- */
  if (/\b(not|non|less|without) (too )?(spicy|hot)\b|\bmild\b|\bbland\b|\bno spice\b/.test(t)) {
    out.maxSpice = 2;
    out.signals.push("mild");
  } else if (/\b(extra|very|super|really) (spicy|hot)\b|\bfiery\b/.test(t)) {
    out.minSpice = 5;
    out.signals.push("spicy");
  } else if (/\b(spicy|hot|teekha|tikha|spice)\b/.test(t)) {
    out.minSpice = 4;
    out.signals.push("spicy");
  }
  if (/\blight\b/.test(t)) {
    out.light = true;
    out.maxSpice = out.maxSpice ?? 3;
    out.signals.push("light");
  }
  if (/\b(veg|vegetarian|jain|vegan)\b/.test(t) && !/\bnon[- ]?veg/.test(t)) {
    out.vegOnly = true;
    out.signals.push("veg");
  }
  if (/\b(breakfast|lunch|dinner|snack|meal)\b/.test(t)) out.signals.push("meal");

  /* ----------------------------- cuisine ----------------------------- */
  for (const [re, cuisine] of CUISINES) {
    if (re.test(t)) {
      out.cuisine = cuisine;
      out.signals.push("cuisine");
      break;
    }
  }

  /* ---------------------------- restaurant ---------------------------- */
  const from = /\bfrom ([a-z][a-z ]*?\d+)\b/.exec(t) ?? /\bfrom ([a-z]+ (?:hub|house|junction|kitchen|cafe|co|point|corner|express|darbar))\b/.exec(t);
  if (from) {
    out.restaurantName = from[1].trim();
    out.signals.push("restaurant");
  }

  /* ------------------------------ dish ------------------------------ */
  const vocab = dishVocabulary();
  // Words inside "no peanuts" / "without dairy" / "gluten free" are exclusions, not the dish being asked for.
  const withoutExclusions = t.replace(avoidRe, " ").replace(/\b([a-z]+(?:[- ]nut)?)[- ]free\b/g, " ");
  const normalized = withoutExclusions.split(" ").map(singular).join(" ");
  const phrase = vocab.phrases.find((p) => p.split(" ").length > 1 && normalized.includes(` ${p.split(" ").map(singular).join(" ")} `));
  if (phrase) out.query = phrase;
  else {
    const words = normalized.split(" ").filter((w) => vocab.words.has(w) || vocab.words.has(`${w}s`));
    const stop = new Set(["veg", "spicy", "special", "light", "sweet", "masala", "hot"]);
    const useful = words.filter((w) => !stop.has(w));
    if (useful.length) out.query = [...new Set(useful)].join(" ");
  }
  if (out.query) out.signals.push("dish");

  /* ---------------------------- quantity ---------------------------- */
  const forN = /\bfor (\d+|two|three|four|five|six|ten|a couple)\b(?! ?(?:rs|rupees|₹|min))/.exec(t);
  const leadingN = /\b(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|twelve|dozen)\s+(?:plates? of |portions? of |x )?([a-z]+)/.exec(t);
  if (leadingN && out.query && out.query.split(" ").some((w) => singular(leadingN[2]) === w || leadingN[2].startsWith(w))) {
    out.quantity = toNumber(leadingN[1]);
  } else if (forN && !/\bfor (\d+) ?(?:rs|rupees)/.test(t)) {
    out.quantity = toNumber(forN[1].replace("a couple", "couple"));
  }

  /* ------------------------------ kinds ------------------------------ */
  const makeIt = /\b(?:make it|make that|change (?:it|that) to|i want|actually)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\b(?!\s*(?:rs|rupees|min))/.exec(t)
    ?? /\b(\d{1,2}|two|three|four|five) (?:of them|of those|of that|portions|plates)\b/.exec(t);
  const swap = /\b(?:swap|replace|change|switch)\s+(?:the |my )?([a-z ]+?)\s+(?:for|with|to)\s+(.+)/.exec(t);
  const pick = /\b(?:option|number|no\.?|#)\s*(\d)\b|\bthe (first|second|third|1st|2nd|3rd) one\b/.exec(t);

  if (isAffirmative(text)) out.kind = "affirm";
  else if (isNegative(text) && text.split(/\s+/).length <= 3) out.kind = "deny";
  else if (/\b(track|where is|where's|status of|how long|eta of)\b.*\b(order|food|delivery|it)\b|\btrack\b/.test(t)) out.kind = "track";
  else if (/\bcancel\b.*\border\b|\bcancel (it|that)\b/.test(t)) out.kind = "cancel";
  else if (swap) {
    out.kind = "swap";
    out.target = swap[1].trim();
    const rest = swap[2];
    out.modifier = /less spicy|milder|mild|not spicy|less hot/.test(rest) ? "less_spicy" : /spicier|more spicy|hotter/.test(rest) ? "more_spicy" : /cheaper|less expensive/.test(rest) ? "cheaper" : "any";
  } else if (makeIt) {
    out.kind = "quantity";
    out.quantity = toNumber(makeIt[1]);
  } else if (/\b(remove|delete|drop|take out)\b/.test(t)) {
    out.kind = "remove";
    out.target = /\b(?:remove|delete|drop|take out)\s+(?:the |my )?([a-z ]+?)(?: from.*)?\s*$/.exec(t)?.[1]?.trim();
  } else if (/\b(clear|empty)\b.*\bcart\b/.test(t)) out.kind = "clear_cart";
  else if (/\b(cart|basket)\b/.test(t) && /\b(show|what|view|see|check)\b/.test(t)) out.kind = "view_cart";
  else if (/\b(usual|same as last time|same as before|repeat (my )?(last )?order|reorder)\b/.test(t)) out.kind = "usual";
  else if (pick) {
    out.kind = "pick";
    const w = pick[1] ?? pick[2];
    out.pickIndex = ({ first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3 } as Record<string, number>)[w] ?? Number(w);
  } else if (/^\s*(hi|hello|hey|namaste|hola|yo)\b/.test(t) && out.signals.length === 0) out.kind = "greeting";
  else if (/\b(help|what can you do)\b/.test(t)) out.kind = "help";
  else out.kind = "order";

  if (out.avoid.length) out.signals.push("allergen");
  return out;
}

/** An ordering request with nothing to act on ("something nice") deserves one clarifying question. */
export function isAmbiguousOrder(p: ParsedIntent): boolean {
  if (p.kind !== "order") return false;
  const actionable = p.signals.filter((s) => s !== "allergen" && s !== "meal");
  return actionable.length === 0;
}
