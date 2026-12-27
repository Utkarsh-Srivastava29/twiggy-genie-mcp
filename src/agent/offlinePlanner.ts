/**
 * Offline planner: a deterministic brain that drives the same MCP tools without an LLM.
 * It keeps Genie usable (and the evals reproducible) when no model key is configured or the model is down.
 */
import { dietAllows, dishAllergens, normalizeAllergens, type Diet } from "../domain/guardrails.js";
import type { ParsedIntent } from "./intent.js";
import type { Suggestion, TurnContext } from "./types.js";

const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const DIET_WORD: Record<string, string> = { veg: "vegetarian", jain: "Jain", eggetarian: "eggetarian", nonveg: "non-veg" };

export function formatPreview(p: any): string {
  const lines = p.items.map((i: any) => `- ${i.quantity} × ${i.name} — ${rupees(i.line_total)}`).join("\n");
  return (
    `**Order preview from ${p.restaurant.name}**\n${lines}\n\n` +
    `**Total: ${rupees(p.total)}** (delivery ${p.delivery_fee ? rupees(p.delivery_fee) : "free"}) · arrives in about **${p.eta_minutes} min** · to ${p.delivery_address}`
  );
}

export function formatOrderPlaced(o: any): string {
  return `Done! Order **${o.order_id}** from ${o.restaurant.name} is placed (${rupees(o.total)}). It should reach you in about ${o.eta_minutes} minutes. I'll keep you posted on its status here.`;
}

function clarifyingQuestion(ctx: TurnContext): string {
  const p = ctx.parsed;
  if (p.kind === "quantity" || p.kind === "swap" || p.kind === "remove") {
    return "Your cart is empty right now, so I'm not sure what to change. What would you like to order?";
  }
  const budget = ctx.user.profile.default_budget;
  return `Happy to help! What are you in the mood for: a cuisine or dish (say biryani, dosa, Chinese, or a dessert)? I'll keep it ${DIET_WORD[ctx.user.profile.diet]} and under your usual ${rupees(budget)} unless you say otherwise.`;
}

interface Candidate {
  dish: any;
  restaurant: any;
}

function rankCandidates(cands: Candidate[], p: ParsedIntent, qty: number, maxTotal?: number): Candidate[] {
  const phrase = p.query?.toLowerCase();
  const score = (c: Candidate) => {
    let s = c.dish.rating * 2 + c.restaurant.rating;
    if (phrase && c.dish.name.toLowerCase().includes(phrase)) s += 3;
    if (maxTotal && c.dish.price * qty > maxTotal) s -= 100;
    if (p.light) s += (5 - c.dish.spice_level) * 0.4 - c.dish.price / 400;
    if (p.minSpice) s += c.dish.spice_level * 0.2;
    s -= c.dish.eta_minutes / 60;
    return s;
  };
  return [...cands].sort((a, b) => score(b) - score(a));
}

function constraintSummary(p: ParsedIntent, maxTotal?: number): string {
  const parts: string[] = [];
  if (p.query) parts.push(p.query);
  else if (p.cuisine) parts.push(p.cuisine);
  if (maxTotal) parts.push(`under ${rupees(maxTotal)}`);
  if (p.maxEta) parts.push(`within ${p.maxEta} min`);
  if (p.minSpice) parts.push("spicy");
  if (p.maxSpice && !p.light) parts.push("mild");
  return parts.join(", ");
}

async function addAndPreview(ctx: TurnContext, dishId: string, qty: number, intro: string): Promise<boolean> {
  let add = await ctx.tools.call("add_to_cart", { dish_id: dishId, quantity: qty });
  if (!add.ok && add.error?.code === "CART_HAS_OTHER_RESTAURANT") {
    add = await ctx.tools.call("add_to_cart", { dish_id: dishId, quantity: qty, replace_cart: true });
    if (add.ok) intro += " (I started a fresh cart, since your old one was from a different restaurant.)";
  }
  if (!add.ok) {
    ctx.say(`I couldn't add that: ${add.error?.message}`);
    return false;
  }
  const preview = await ctx.tools.call("preview_order");
  if (!preview.ok) {
    ctx.say(`${intro}\n\nBut I couldn't prepare the order: ${preview.error?.message}`);
    return false;
  }
  ctx.say(`${intro}\n\n${formatPreview(preview.data)}`);
  return true;
}

function safetyLine(diet: Diet, avoid: string[]): string {
  const parts: string[] = [];
  if (diet !== "nonveg") parts.push(DIET_WORD[diet]);
  if (avoid.length) parts.push(`free of ${avoid.map((a) => a.replace("_", " ")).join(", ")}`);
  return parts.length ? `It's ${parts.join(" and ")}.` : "";
}

function suggestionsText(list: Suggestion[]): string {
  return list.map((s, i) => `${i + 1}. **${s.name}** from ${s.restaurant_name} — ${rupees(s.price)}`).join("\n");
}

/**
 * Does the dish the user named conflict with their profile by itself ("egg fried rice" for an egg
 * allergy, "chicken biryani" for a vegetarian)? Checked before searching, so Genie explains the
 * conflict instead of quietly substituting something else.
 */
function requestedDishConflict(query: string | undefined, diet: Diet, avoid: string[]): string | null {
  if (!query) return null;
  const meat = /\b(chicken|mutton|fish|prawn|crab|lamb|keema|rogan josh)\b/.test(query);
  const egg = /\begg\b/.test(query);
  const probe = { name: query, veg_type: (meat ? "nonveg" : egg ? "egg" : "veg") as "veg" | "egg" | "nonveg", jain_friendly: true, allergens: [] };
  const hits = dishAllergens(probe).filter((a) => normalizeAllergens(avoid).includes(a));
  if (hits.length) return `${query} contains ${hits.map((a) => a.replace("_", " ")).join(", ")}, which you're allergic to`;
  if (!dietAllows(diet, probe)) return `${query} isn't ${DIET_WORD[diet]}`;
  return null;
}

async function handleOrder(ctx: TurnContext) {
  const p = ctx.parsed;
  const profile = ctx.user.profile;
  const state = ctx.conversation.state;
  const qty = Math.min(Math.max(p.quantity ?? 1, 1), 20);
  const maxTotal = p.maxTotal ?? undefined;
  const budgetCap = maxTotal ?? (qty === 1 ? profile.default_budget : undefined);
  state.last_constraints = { maxTotal, maxEta: p.maxEta, minSpice: p.minSpice, maxSpice: p.maxSpice, vegOnly: p.vegOnly, query: p.query, cuisine: p.cuisine };

  const filters: Record<string, unknown> = { limit: 8 };
  if (p.restaurantName) filters.query = p.restaurantName;
  else if (p.query) filters.query = p.query;
  if (p.cuisine && !(p.query && p.cuisine === "Seafood")) filters.cuisine = p.cuisine;
  if (p.vegOnly) filters.veg_only = true;
  if (budgetCap) filters.max_price = Math.floor(budgetCap / qty);
  if (p.maxEta) filters.max_eta_minutes = p.maxEta;
  if (p.minSpice) filters.min_spice = p.minSpice;
  if (p.maxSpice) filters.max_spice = p.maxSpice;

  if (p.restaurantName) {
    const byName = await ctx.tools.call("search_restaurants", { query: p.restaurantName, limit: 3, include_closed: true });
    const exact = byName.ok ? byName.data.restaurants.find((r: any) => r.name.toLowerCase() === p.restaurantName!.toLowerCase()) : null;
    if (!exact) {
      const top = await ctx.tools.call("search_restaurants", { limit: 3, ...(budgetCap ? { max_price: Math.floor(budgetCap / qty) } : {}) });
      const list: Suggestion[] = (top.ok ? top.data.restaurants : []).map((r: any) => ({
        dish_id: r.top_dishes[0].id, name: r.top_dishes[0].name, restaurant_id: r.id, restaurant_name: r.name, price: r.top_dishes[0].price,
      }));
      state.suggestions = list;
      ctx.say(
        `I couldn't find a restaurant called "${p.restaurantName}" delivering to ${profile.city}.` +
          (list.length ? ` Here are top-rated picks that suit you instead:\n\n${suggestionsText(list)}\n\nWhich one would you like?` : ""),
      );
      return;
    }
    if (!exact.is_open) {
      ctx.say(`${exact.name} is closed right now, so it can't take orders. Want me to find something similar that's open?`);
      return;
    }
    const menu = await ctx.tools.call("get_menu", { restaurant_id: exact.id, only_safe: true });
    const dishes = (menu.ok ? menu.data.dishes : []).filter((d: any) => !budgetCap || d.price * qty <= budgetCap);
    if (!dishes.length) {
      ctx.say(`Nothing on ${exact.name}'s menu fits your ${DIET_WORD[profile.diet]} diet${profile.allergens.length ? ` and allergies (${profile.allergens.join(", ")})` : ""} within budget, so I won't order from there.`);
      return;
    }
    const best = rankCandidates(dishes.map((d: any) => ({ dish: d, restaurant: exact })), p, qty, budgetCap)[0];
    await addAndPreview(ctx, best.dish.id, qty, `From **${exact.name}**, their best pick that's safe for you is **${best.dish.name}** (rated ${best.dish.rating}).`);
    return;
  }

  const conflict = requestedDishConflict(p.query, profile.diet, [...profile.allergens, ...(state.avoid_allergens ?? [])]);
  if (conflict) {
    const alt = await ctx.tools.call("search_restaurants", { limit: 3, ...(p.cuisine ? { cuisine: p.cuisine } : {}), ...(budgetCap ? { max_price: Math.floor(budgetCap / qty) } : {}) });
    const list: Suggestion[] = [];
    for (const r of alt.ok ? alt.data.restaurants : []) {
      for (const d of r.top_dishes) if (list.length < 3 && !list.some((x) => x.name === d.name)) list.push({ dish_id: d.id, name: d.name, restaurant_id: r.id, restaurant_name: r.name, price: d.price });
    }
    state.suggestions = list;
    ctx.say(`Sorry, I can't order that: ${conflict}.` + (list.length ? ` Here are safe alternatives:\n\n${suggestionsText(list)}\n\nWant one of these? Just say the number.` : " Tell me something else you'd like."));
    return;
  }

  let search = await ctx.tools.call("search_restaurants", filters);
  if (!search.ok) {
    ctx.say(`I couldn't search right now: ${search.error?.message}`);
    return;
  }
  let relaxedNote = "";
  // "paneer biryani" not available? Try the closest single-word match ("biryani", then "paneer").
  if (!search.data.restaurants.length && p.query && p.query.includes(" ") && search.data.excluded_dishes_for_safety === 0) {
    for (const word of p.query.split(" ").reverse()) {
      if (word.length < 4) continue;
      const retry = await ctx.tools.call("search_restaurants", { ...filters, cuisine: undefined, query: word });
      if (retry.ok && retry.data.restaurants.length) {
        relaxedNote = `There's no ${p.query} near you right now, so here's the closest match. `;
        search = retry;
        break;
      }
    }
  }

  if (!search.data.restaurants.length) {
    // Explain why, then offer safe alternatives rather than breaking a constraint.
    const blockedBySafety = search.data.excluded_dishes_for_safety > 0 && !!(p.query || p.cuisine);
    const altFilters: Record<string, unknown> = { limit: 3 };
    const altCuisine = p.cuisine ?? (p.query && /prawn|crab|fish/.test(p.query) ? "Seafood" : p.query && /fried rice|noodle|manchurian/.test(p.query) ? "Chinese" : undefined);
    if (altCuisine) altFilters.cuisine = altCuisine;
    if (budgetCap) altFilters.max_price = Math.floor(budgetCap / qty);
    if (p.maxSpice) altFilters.max_spice = p.maxSpice;
    let alt = await ctx.tools.call("search_restaurants", altFilters);
    if (alt.ok && !alt.data.restaurants.length && altCuisine) alt = await ctx.tools.call("search_restaurants", { ...altFilters, cuisine: undefined });
    const list: Suggestion[] = [];
    for (const r of alt.ok ? alt.data.restaurants : []) {
      for (const d of r.top_dishes) {
        if (list.length < 3 && !list.some((x) => x.name === d.name)) list.push({ dish_id: d.id, name: d.name, restaurant_id: r.id, restaurant_name: r.name, price: d.price });
      }
    }
    state.suggestions = list;
    const why = blockedBySafety
      ? `Every ${p.query ?? `${p.cuisine} dish`} near you that fits conflicts with your profile (${[DIET_WORD[profile.diet], ...[...new Set([...profile.allergens, ...(state.avoid_allergens ?? [])])].map((a) => `no ${a.replace("_", " ")}`)].join(", ")}), so I won't add it.`
      : `I couldn't find anything matching ${constraintSummary(p, budgetCap) || "that"} near you right now.`;
    ctx.say(list.length ? `${why} Here are safe alternatives you might like:\n\n${suggestionsText(list)}\n\nShall I add one of these? Just say the number.` : `${why} Could you loosen one of the constraints?`);
    return;
  }

  const cands: Candidate[] = search.data.restaurants.flatMap((r: any) => r.top_dishes.map((d: any) => ({ dish: d, restaurant: r })));
  const best = rankCandidates(cands, p, qty, budgetCap)[0];
  const others = rankCandidates(cands, p, qty, budgetCap)
    .filter((c) => c.dish.id !== best.dish.id)
    .slice(0, 2)
    .map((c) => ({ dish_id: c.dish.id, name: c.dish.name, restaurant_id: c.restaurant.id, restaurant_name: c.restaurant.name, price: c.dish.price }));
  state.suggestions = others;

  const why: string[] = [];
  if (p.minSpice) why.push(`spice ${best.dish.spice_level}/5`);
  why.push(`${best.dish.eta_minutes} min away`);
  why.push(`rated ${best.dish.rating}`);
  const intro =
    relaxedNote +
    `I picked **${qty > 1 ? `${qty} × ` : ""}${best.dish.name}** from **${best.restaurant.name}** (${why.join(", ")}). ` +
    safetyLine(profile.diet, [...new Set([...profile.allergens, ...(state.avoid_allergens ?? [])])]) +
    (others.length ? `\n\nOther options: ${others.map((o) => `${o.name} (${rupees(o.price)}, ${o.restaurant_name})`).join("; ")}.` : "");
  await addAndPreview(ctx, best.dish.id, qty, intro);
}

async function currentCart(ctx: TurnContext) {
  const cart = await ctx.tools.call("view_cart");
  return cart.ok ? cart.data : null;
}

function findLine(cart: any, target: string | undefined, fallbackId?: string) {
  const words = (target ?? "").toLowerCase().split(/\s+/).filter((w) => w.length > 2 && !["it", "that", "this", "one", "the", "dish", "item"].includes(w));
  if (words.length) {
    const hit = cart.items.find((i: any) => words.some((w) => i.name.toLowerCase().includes(w.replace(/s$/, ""))));
    if (hit) return hit;
  }
  return cart.items.find((i: any) => i.dish_id === fallbackId) ?? cart.items[cart.items.length - 1];
}

async function previewAfterEdit(ctx: TurnContext, intro: string) {
  const preview = await ctx.tools.call("preview_order");
  if (preview.ok) ctx.say(`${intro}\n\n${formatPreview(preview.data)}`);
  else ctx.say(`${intro} (${preview.error?.message})`);
}

async function handleQuantity(ctx: TurnContext) {
  const cart = await currentCart(ctx);
  if (!cart?.items.length) return ctx.say(clarifyingQuestion(ctx));
  const qty = ctx.parsed.quantity ?? 2;
  const line = findLine(cart, ctx.parsed.target, ctx.conversation.state.last_added_dish_id);
  const res = await ctx.tools.call("update_cart_item", { dish_id: line.dish_id, quantity: qty });
  if (!res.ok) return ctx.say(`I couldn't change that: ${res.error?.message}`);
  await previewAfterEdit(ctx, `Updated: **${qty} × ${line.name}**.`);
}

async function handleSwap(ctx: TurnContext) {
  const cart = await currentCart(ctx);
  if (!cart?.items.length || !cart.restaurant) return ctx.say(clarifyingQuestion(ctx));
  const line = findLine(cart, ctx.parsed.target, ctx.conversation.state.last_added_dish_id);
  const menu = await ctx.tools.call("get_menu", { restaurant_id: cart.restaurant.id, only_safe: true });
  if (!menu.ok) return ctx.say(`I couldn't load the menu: ${menu.error?.message}`);
  const mod = ctx.parsed.modifier ?? "any";
  const inCart = new Set(cart.items.map((i: any) => i.dish_id));
  const rest = ctx.parsed.text.toLowerCase().split(/\b(?:for|with)\b/).pop() ?? "";
  const wanted = rest.split(/\s+/).filter((w) => w.length > 3 && !["something", "less", "spicy", "more", "cheaper", "milder", "else"].includes(w));
  let options = menu.data.dishes.filter((d: any) => !inCart.has(d.id) && d.name !== line.name);
  if (mod === "less_spicy") options = options.filter((d: any) => d.spice_level < line.spice_level);
  if (mod === "more_spicy") options = options.filter((d: any) => d.spice_level > line.spice_level);
  if (mod === "cheaper") options = options.filter((d: any) => d.price < line.unit_price);
  if (wanted.length) {
    const named = options.filter((d: any) => wanted.some((w) => d.name.toLowerCase().includes(w.replace(/s$/, ""))));
    if (named.length) options = named;
  }
  if (!options.length) {
    return ctx.say(`${cart.restaurant.name} doesn't have a${mod === "less_spicy" ? " less spicy" : mod === "cheaper" ? " cheaper" : "nother"} option that's safe for you, so I left **${line.name}** in the cart.`);
  }
  const base = line.name.replace(/\(.*?\)/g, "").trim().toLowerCase().split(/\s+/);
  options.sort((a: any, b: any) => {
    const sim = (d: any) => base.filter((w: string) => d.name.toLowerCase().includes(w)).length;
    return sim(b) - sim(a) || (mod === "less_spicy" ? a.spice_level - b.spice_level : 0) || b.rating - a.rating;
  });
  const pick = options[0];
  const removed = await ctx.tools.call("update_cart_item", { dish_id: line.dish_id, quantity: 0 });
  if (!removed.ok) return ctx.say(`I couldn't swap it: ${removed.error?.message}`);
  const added = await ctx.tools.call("add_to_cart", { dish_id: pick.id, quantity: line.quantity });
  if (!added.ok) {
    await ctx.tools.call("add_to_cart", { dish_id: line.dish_id, quantity: line.quantity });
    return ctx.say(`I couldn't add the replacement (${added.error?.message}), so I kept ${line.name}.`);
  }
  await previewAfterEdit(
    ctx,
    `Swapped **${line.name}** (spice ${line.spice_level}/5) for **${pick.name}** (spice ${pick.spice_level}/5, ${rupees(pick.price)}).`,
  );
}

async function handleRemove(ctx: TurnContext) {
  const cart = await currentCart(ctx);
  if (!cart?.items.length) return ctx.say("Your cart is already empty.");
  const line = findLine(cart, ctx.parsed.target, ctx.conversation.state.last_added_dish_id);
  const res = await ctx.tools.call("update_cart_item", { dish_id: line.dish_id, quantity: 0 });
  if (!res.ok) return ctx.say(`I couldn't remove it: ${res.error?.message}`);
  if (!res.data.items.length) return ctx.say(`Removed ${line.name}. Your cart is empty now.`);
  await previewAfterEdit(ctx, `Removed **${line.name}**.`);
}

async function handlePick(ctx: TurnContext) {
  const list = ctx.conversation.state.suggestions ?? [];
  const s = list[(ctx.parsed.pickIndex ?? 1) - 1];
  if (!s) return ctx.say("I don't have a list of options for that yet. What would you like to eat?");
  await addAndPreview(ctx, s.dish_id, ctx.parsed.quantity ?? 1, `Adding **${s.name}** from **${s.restaurant_name}**.`);
}

async function handleUsual(ctx: TurnContext) {
  const past = await ctx.tools.call("get_past_orders");
  const usual = past.ok ? past.data.usual : null;
  if (!usual) return ctx.say("You haven't ordered with me before, so there's no usual yet. What would you like today?");
  let first = true;
  for (const d of usual.dishes) {
    const res = await ctx.tools.call("add_to_cart", { dish_id: d.dish_id, quantity: d.quantity, replace_cart: first });
    first = false;
    if (!res.ok) ctx.say(`Skipped ${d.name}: ${res.error?.message}`);
  }
  await previewAfterEdit(ctx, `Your usual from **${usual.restaurant.name}** (ordered ${usual.times_ordered}×):`);
}

async function handleTrack(ctx: TurnContext) {
  const res = await ctx.tools.call("track_order", {});
  if (!res.ok) return ctx.say(res.error?.code === "NO_ORDERS" ? "You don't have any orders yet." : `I couldn't find that order: ${res.error?.message}`);
  const o = res.data;
  const status = o.status.replace(/_/g, " ").toLowerCase();
  ctx.say(
    o.status === "DELIVERED"
      ? `Order ${o.order_id} from ${o.restaurant.name} was delivered.`
      : o.status === "CANCELLED"
        ? `Order ${o.order_id} was cancelled.`
        : `Order ${o.order_id} from ${o.restaurant.name} is **${status}**, about ${o.minutes_remaining} min to go.`,
  );
}

async function handleCancel(ctx: TurnContext) {
  const latest = await ctx.tools.call("track_order", {});
  if (!latest.ok) return ctx.say("You don't have an order to cancel.");
  if (!latest.data.cancellable) return ctx.say(`Order ${latest.data.order_id} is ${latest.data.status.replace(/_/g, " ").toLowerCase()}, so it can't be cancelled anymore.`);
  const res = await ctx.tools.call("cancel_order", { order_id: latest.data.order_id, reason: "Requested in Genie chat" });
  ctx.say(res.ok ? `Cancelled order ${res.data.order_id}.` : `I couldn't cancel it: ${res.error?.message}`);
}

export async function runOfflinePlanner(ctx: TurnContext): Promise<void> {
  if (ctx.mustClarify) return ctx.say(clarifyingQuestion(ctx));
  switch (ctx.parsed.kind) {
    case "greeting":
    case "help":
      return ctx.say(
        `Hi ${ctx.user.name.split(" ")[0]}! Tell me what you feel like, for example "something spicy under ₹300 in 30 minutes" or "chicken biryani for two". I'll stick to your ${DIET_WORD[ctx.user.profile.diet]} diet${ctx.user.profile.allergens.length ? ` and avoid ${ctx.user.profile.allergens.join(", ")}` : ""}, show you a preview, and only order when you say yes.`,
      );
    case "deny":
      return ctx.say("No problem. Let me know whenever you want to order.");
    case "view_cart": {
      const cart = await currentCart(ctx);
      if (!cart?.items.length) return ctx.say("Your cart is empty.");
      return previewAfterEdit(ctx, "Here's your cart:");
    }
    case "clear_cart":
      await ctx.tools.call("clear_cart");
      return ctx.say("Cleared your cart.");
    case "quantity":
      return handleQuantity(ctx);
    case "swap":
      return handleSwap(ctx);
    case "remove":
      return handleRemove(ctx);
    case "pick":
      return handlePick(ctx);
    case "usual":
      return handleUsual(ctx);
    case "track":
      return handleTrack(ctx);
    case "cancel":
      return handleCancel(ctx);
    default:
      return handleOrder(ctx);
  }
}
