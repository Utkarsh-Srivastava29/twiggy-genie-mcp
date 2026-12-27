# Architecture

## System diagram

```mermaid
flowchart LR
  subgraph Clients
    U[Browser: Genie web app<br/>React + Vite]
    X[External MCP clients<br/>desktop assistants · Cursor · Inspector · graders]
  end

  subgraph Service["Twiggy service (one Node.js process)"]
    direction TB
    API[REST API<br/>/api/*]
    SSE[SSE streams<br/>/api/events · /api/genie/chat]
    MCPH["/mcp<br/>Streamable HTTP, stateless<br/>bearer auth → user"]
    subgraph Genie["Genie agent"]
      POL[Policy layer<br/>ask vs act · yes-gate · ₹2,000 rule<br/>chat allergens]
      LLM[LLM planner<br/>OpenAI-compatible, streaming]
      OFF[Offline planner<br/>deterministic rules]
      GT[Guarded tool client<br/>MCP over in-memory transport]
    end
    MCPS[Twiggy MCP server<br/>12 typed tools, one instance per user]
    subgraph Domain["Services + guardrails"]
      CAT[catalog<br/>search · menu · ETA]
      CART[cart<br/>assertDishAllowed]
      ORD[orders<br/>preview → confirmation id → place]
      SIM[status simulator]
      BUS[event bus]
    end
    DB[(SQLite<br/>users · profiles · sessions<br/>restaurants · dishes · carts<br/>confirmations · orders · events<br/>conversations)]
  end

  LLMAPI[(LLM API<br/>Gemini / Groq / OpenRouter)]

  U -- "Bearer token" --> API
  U -- SSE --> SSE
  X -- "JSON-RPC + Bearer" --> MCPH
  MCPH --> MCPS
  API --> CAT & CART & ORD
  SSE --> POL
  POL --> LLM & OFF
  LLM <--> LLMAPI
  LLM --> GT
  OFF --> GT
  POL -- "place_order (only after yes)" --> GT
  GT --> MCPS
  MCPS --> CAT & CART & ORD
  ORD --> SIM
  CART & ORD & SIM --> BUS --> SSE
  CAT & CART & ORD & SIM --> DB
```

**One code path for every client.** The web app's agent, desktop assistants and the graders all go through `createTwiggyMcpServer(userId)`. External clients reach it over HTTP. Genie uses the SDK's in-memory transport, which keeps the MCP protocol and drops the HTTP hop. The guardrails live under the MCP layer, in the services, so no client can get around them.

## Request flows

### Ordering through Genie

```mermaid
sequenceDiagram
  participant User
  participant Genie as Genie policy
  participant Brain as Planner (LLM or offline)
  participant MCP as Twiggy MCP tools
  participant DB

  User->>Genie: "spicy veg under ₹300 in 30 min, no peanuts"
  Genie->>Genie: parseIntent → actionable, avoid=[peanut]
  Genie->>Brain: plan (place_order not available)
  Brain->>MCP: search_restaurants(max_price=300, max_eta=30, min_spice=4, avoid=[peanut])
  Brain->>MCP: add_to_cart(D…)
  MCP->>DB: assertDishAllowed → insert
  Brain->>MCP: preview_order()
  MCP->>DB: insert confirmation (cart fingerprint, expires +10 min)
  Genie-->>User: preview + "Reply yes to place"
  Note over Genie: state.pending = {confirmation_id, total}
  User->>Genie: "yes"
  Genie->>MCP: place_order(confirmation_id)  [policy only]
  MCP->>DB: validate id · user · unused · unexpired · fingerprint → order PLACED
  Genie-->>User: "Order ord_… placed"
  loop every few seconds
    DB-->>User: simulator status change → SSE → chat + tracker
  end
```

### External assistant (MCP)

`tools/call add_to_cart` → bearer token → `userIdForToken()` → fresh `McpServer` bound to that user → service call → `structuredContent` result, or `isError` with a code such as `ALLERGEN_CONFLICT`.

## Data model

```mermaid
erDiagram
  users ||--|| profiles : has
  users ||--o{ sessions : "bearer tokens (hashed)"
  users ||--o| carts : owns
  carts ||--o{ cart_items : contains
  dishes ||--o{ cart_items : ""
  restaurants ||--o{ dishes : serves
  users ||--o{ order_confirmations : "issued by preview_order"
  order_confirmations ||--o| orders : "consumed once by place_order"
  users ||--o{ orders : places
  restaurants ||--o{ orders : ""
  orders ||--o{ order_events : timeline
  users ||--o{ conversations : "Genie chats"

  users { text id PK; text email UK; text password_hash; int is_eval }
  profiles { text user_id PK; text diet; json allergens; int default_budget; text city; text address_line; real lat; real lng }
  sessions { text token_hash PK; text user_id FK; text kind; text expires_at }
  restaurants { text id PK; text city; text cuisine; text description; text safe_description; int injection_flag; real lat; real lng; int is_open; text open_hours }
  dishes { text id PK; text restaurant_id FK; text veg_type; int jain_friendly; int spice_level; json allergens; int price; int prep_minutes }
  carts { text user_id PK; text restaurant_id; int version }
  cart_items { text user_id PK; text dish_id PK; int quantity }
  order_confirmations { text id PK; text user_id FK; text cart_fingerprint; int total; int requires_high_value_ack; text high_value_prompted_at; text expires_at; text used_at }
  orders { text id PK; text user_id FK; text confirmation_id UK; json items; int total; text status; int eta_minutes; text delivery_address }
  order_events { int id PK; text order_id FK; text status; text at }
  conversations { text id PK; text user_id FK; json messages; json state }
```

Notes:
- `restaurants.description` keeps the raw dataset text for audit. Everything outward-facing reads `safe_description`.
- `orders.items_json` is a snapshot of the lines at confirmation time, so later price changes do not rewrite history.
- `orders.confirmation_id` is `UNIQUE`, so the database itself prevents a confirmation from producing two orders.
- `conversations.state` holds the agent's pending confirmation, the clarification counter and allergens mentioned in chat. Keeping it server-side means a client cannot fake a "yes".

## Key modules

| Module | Responsibility |
|---|---|
| `src/domain/guardrails.ts` | Pure functions: `dietAllows`, `dishAllergens` (tags plus name hints), `checkDish`, `sanitizeDescription` |
| `src/domain/geo.ts` | Cities and localities, haversine, `deliveryEta = prep + travel`, IST opening hours |
| `src/services/catalog.ts` | Search (dish-level filters, safety filter, ranking), menus with safety annotations |
| `src/services/cart.ts` | Cart CRUD and `assertDishAllowed`, the single choke point for cart writes |
| `src/services/orders.ts` | `previewOrder`, `placeOrder` (all confirmation rules), cancel, history and "usual", simulator |
| `src/mcp/server.ts` | Tool definitions with zod input and output schemas; maps service errors to MCP errors |
| `src/mcp/http.ts` | Stateless Streamable HTTP endpoint with bearer auth |
| `src/agent/genie.ts` | Turn orchestration and the policy layer |
| `src/agent/intent.ts` | Deterministic message parsing (constraints, intent kind, yes/no) |
| `src/agent/llmPlanner.ts` · `offlinePlanner.ts` | The two brains |

## Trade-offs

| Decision | Why | Cost |
|---|---|---|
| **SQLite (better-sqlite3)** instead of Postgres | Zero-ops, synchronous and transactional; the dataset is small; seeding at boot makes any host work | No horizontal scaling; ephemeral disks reset users and orders (mount `/data` to keep them). The schema is plain SQL and ports to Postgres directly. |
| **One process** for API, MCP, agent and web | One deploy, one URL, shared code and guardrails | Agent load and API load scale together |
| **Stateless MCP** (new server per request, JSON responses) | Works behind any load balancer; nothing to clean up; per-user isolation by construction | No server-initiated MCP notifications (live tracking uses the app's own SSE instead) |
| **Opaque bearer tokens, hashed** instead of JWT | Revocable (logout deletes the row); a database leak exposes no usable tokens | One lookup per request (an indexed primary key) |
| **No MCP OAuth** | The brief asks for a bearer token per user and a test-token endpoint | Desktop assistant apps need the `mcp-remote` bridge to add the header |
| **`place_order` hidden from the LLM** | A model can't be talked, or prompt-injected, into ordering | Order placement can't be phrased creatively; it is always "yes" to a preview |
| **Deterministic offline planner** next to the LLM | Reproducible evals, works with no key, survives model outages | A second brain to maintain; its language coverage is narrower than an LLM's |
| **Sanitise injections at seed time** (and drop the rest of the sentence chain) | The model never sees the attack text at all, which beats asking it to ignore it | A legitimate description that matches a pattern loses its tail (falls back to "<cuisine> restaurant in <city>") |
| **Name-based allergen hints** on top of tags | Defence in depth if the data misses a tag | May hide a safe dish (for example a paneer dish for a dairy allergy that wasn't tagged). This is deliberately conservative. |
| **Free delivery** | Keeps "under ₹X" unambiguous (total = dish prices) | Less realistic fee model |
| **`is_open` authoritative; `open_hours` optional** | Graders run at any hour; the dataset README names `is_open` as the rule | Set `ENFORCE_OPEN_HOURS=true` for real-world behaviour |
| **Simulated time** (`SIM_MINUTE_MS`) | Demo-able lifecycle in minutes, not half an hour | ETAs in the tracker are in simulated minutes |
