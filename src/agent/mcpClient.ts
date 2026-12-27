import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTwiggyMcpServer } from "../mcp/server.js";

export interface ToolOutcome {
  ok: boolean;
  data: any;
  error?: { code: string; message: string; details?: unknown };
  ms: number;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Genie talks to Twiggy through the very same MCP server that external assistants use,
 * over an in-process MCP transport (no HTTP hop, same tools, schemas and guardrails).
 */
export class TwiggyToolClient {
  private client: Client;
  private ready: Promise<void>;
  tools: ToolSpec[] = [];

  constructor(public userId: string) {
    const client = new Client({ name: "genie", version: "1.0.0" });
    this.client = client;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createTwiggyMcpServer(userId);
    this.ready = (async () => {
      await server.connect(serverSide);
      await client.connect(clientSide);
      const listed = await client.listTools();
      this.tools = listed.tools.map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema as Record<string, unknown> }));
    })();
  }

  async init(): Promise<this> {
    await this.ready;
    return this;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
    await this.ready;
    const started = Date.now();
    try {
      const res: any = await this.client.callTool({ name, arguments: args });
      const ms = Date.now() - started;
      if (res.isError) {
        const text = res.content?.[0]?.text ?? "";
        let error = { code: "TOOL_ERROR", message: text };
        try {
          error = JSON.parse(text).error ?? error;
        } catch {
          /* plain-text error from the SDK (e.g. schema validation) */
        }
        return { ok: false, data: null, error, ms };
      }
      return { ok: true, data: res.structuredContent ?? null, ms };
    } catch (err: any) {
      return { ok: false, data: null, error: { code: "TOOL_ERROR", message: String(err?.message ?? err) }, ms: Date.now() - started };
    }
  }

  async close() {
    await this.client.close().catch(() => undefined);
  }
}
