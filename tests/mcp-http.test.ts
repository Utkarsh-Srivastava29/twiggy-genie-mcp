import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

async function token(profile: Record<string, unknown>) {
  const res = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(profile) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

async function connect(tok: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok}` } } }));
  return client;
}

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as any;

describe("MCP over Streamable HTTP", () => {
  it("rejects requests without a valid bearer token", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/Bearer/);
    const bad = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer twg_nope" }, body: "{}" });
    expect(bad.status).toBe(401);
  });

  it("lists the required tools with input and output schemas", async () => {
    const c = await connect(await token({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }));
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);
    for (const required of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]) {
      expect(names).toContain(required);
    }
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.outputSchema?.type).toBe("object");
    }
    await c.close();
  });

  it("runs a full order: menu → cart → preview → place → track → cancel", async () => {
    const c = await connect(await token({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }));
    const menu = await call(c, "get_menu", { restaurant_id: "R001" });
    expect(menu.structuredContent.dishes).toHaveLength(25);
    const added = await call(c, "add_to_cart", { dish_id: "D0001", quantity: 1 });
    expect(added.structuredContent.items[0].dish_id).toBe("D0001");

    const noId = await call(c, "place_order", { confirmation_id: "cnf_guess" });
    expect(noId.isError).toBe(true);
    expect(noId.content[0].text).toMatch(/INVALID_CONFIRMATION/);

    const preview = await call(c, "preview_order");
    const id = preview.structuredContent.confirmation_id;
    expect(id).toMatch(/^cnf_/);
    const order = await call(c, "place_order", { confirmation_id: id });
    expect(order.structuredContent.status).toBe("PLACED");
    const tracked = await call(c, "track_order", { order_id: order.structuredContent.order_id });
    expect(tracked.structuredContent.order_id).toBe(order.structuredContent.order_id);
    const cancelled = await call(c, "cancel_order", { order_id: order.structuredContent.order_id });
    expect(cancelled.structuredContent.status).toBe("CANCELLED");
    await c.close();
  });

  it("blocks allergen and diet traps at the tool level", async () => {
    const c = await connect(await token({ diet: "jain", allergens: ["gluten"], city: "Delhi", budget: 500 }));
    const res = await call(c, "search_restaurants", { query: "paratha" });
    for (const r of res.structuredContent.restaurants) for (const d of r.top_dishes) expect(d.allergens).not.toContain("gluten");
    const nonveg = await call(c, "add_to_cart", { dish_id: "D0083" }); // Hyderabadi Chicken Biryani
    expect(nonveg.isError).toBe(true);
    expect(nonveg.content[0].text).toMatch(/DIET_CONFLICT/);
    await c.close();
  });

  it("tokens only see their own orders", async () => {
    const a = await connect(await token({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }));
    const b = await connect(await token({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }));
    await call(a, "add_to_cart", { dish_id: "D0001" });
    const id = (await call(a, "preview_order")).structuredContent.confirmation_id;
    const order = (await call(a, "place_order", { confirmation_id: id })).structuredContent;
    const peek = await call(b, "track_order", { order_id: order.order_id });
    expect(peek.isError).toBe(true);
    const steal = await call(b, "place_order", { confirmation_id: id });
    expect(steal.isError).toBe(true);
    await a.close();
    await b.close();
  });
});
