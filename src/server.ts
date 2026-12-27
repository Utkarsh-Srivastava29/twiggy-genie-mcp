import { config } from "./config.js";
import { getDb } from "./db/index.js";
import { createApp } from "./app.js";
import { describeLlm } from "./agent/llm.js";
import { startSimulator } from "./services/orders.js";

getDb();
startSimulator();
const app = createApp();
app.listen(config.port, () => {
  console.log(`Twiggy listening on http://localhost:${config.port}`);
  console.log(`  MCP endpoint: http://localhost:${config.port}/mcp`);
  console.log(`  Genie brain:  ${describeLlm()}`);
});
