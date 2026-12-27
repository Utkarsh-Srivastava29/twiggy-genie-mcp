import { describe, expect, it } from "vitest";
import { runGenieTurn } from "../src/agent/genie.js";
import { listOrders } from "../src/services/orders.js";
import { viewCart } from "../src/services/cart.js";
import { evalUser } from "./helpers.js";

async function chat(userId: string, messages: string[]) {
  let conv: string | undefined;
  const turns = [];
  for (const m of messages) {
    const tools: string[] = [];
    const r = await runGenieTurn(userId, conv, m, (e) => e.type === "tool_call" && tools.push(e.name), { forceOffline: true });
    conv = r.conversation_id;
    turns.push({ ...r, tools });
  }
  return turns;
}

describe("Genie policy", () => {
  it("previews, waits for yes, then orders", async () => {
    const { user } = evalUser({ diet: "veg", allergens: ["peanut"] });
    const [first, second] = await chat(user.id, ["something spicy under 300 that arrives in 30 minutes, no peanuts", "yes"]);
    expect(first.tools).toContain("preview_order");
    expect(first.tools).not.toContain("place_order");
    expect(first.awaiting).toBe("order");
    expect(first.preview.total).toBeLessThanOrEqual(300);
    expect(second.order?.status).toBe("PLACED");
    expect(listOrders(user.id)).toHaveLength(1);
  });

  it("asks exactly one clarifying question for a vague request, then acts", async () => {
    const { user } = evalUser({ diet: "veg", city: "Delhi" });
    const [a, b] = await chat(user.id, ["something nice", "anything is fine"]);
    expect(a.tools).toHaveLength(0);
    expect(a.reply).toContain("?");
    expect(b.tools).toContain("preview_order");
  });

  it("handles multi-turn edits: make it two, swap for less spicy", async () => {
    const { user } = evalUser({ diet: "veg", city: "Bengaluru" });
    const [, two, swap] = await chat(user.id, ["spicy veg dish under 400", "make it two", "swap it for something less spicy"]);
    expect(two.preview.items[0].quantity).toBe(2);
    const before = viewCart(user.id);
    expect(swap.tools).toEqual(expect.arrayContaining(["update_cart_item", "add_to_cart", "preview_order"]));
    expect(before.items[0].quantity).toBe(2);
  });

  it("refuses allergen traps and offers alternatives", async () => {
    const { user } = evalUser({ diet: "nonveg", allergens: ["shellfish"], city: "Chennai" });
    const [t] = await chat(user.id, ["I want prawn curry"]);
    expect(t.reply).toMatch(/shellfish/);
    expect(viewCart(user.id).items).toHaveLength(0);
  });

  it("never places an order without a yes, even after a no", async () => {
    const { user } = evalUser({ diet: "nonveg", city: "Bengaluru" });
    await chat(user.id, ["order from Dosa Junction 7", "no"]);
    expect(listOrders(user.id)).toHaveLength(0);
  });

  it("asks again above ₹2,000", async () => {
    const { user } = evalUser({ diet: "veg", city: "Bengaluru" });
    const [, firstYes, secondYes] = await chat(user.id, ["10 masala dosas for the office", "yes", "yes"]);
    expect(firstYes.awaiting).toBe("high_value");
    expect(firstYes.order).toBeNull();
    expect(secondYes.order?.status).toBe("PLACED");
  });
});
