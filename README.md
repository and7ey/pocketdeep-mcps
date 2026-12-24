# PocketDeep MCP Servers

Public collection of local Node.js MCP servers used by **PocketDeep** (iOS) and
compatible MCP hosts. Each MCP server lives in its own top-level folder so new
servers can be added without changing existing ones.

## Servers

| Folder | MCP id | Tools | Notes |
| --- | --- | --- | --- |
| [`ozon-mcp`](ozon-mcp/) | `ozon-mcp` | 21 | Ozon marketplace: search, smart search jobs, card, reviews, cart/favorites, full order history (all years, search/pagination), checkout/topup/order confirmation; antibot solver in `antibot/`. Uses the generic `webSession` capability of the PocketDeep host. |

## Repository layout

```
<name>-mcp/
  plugin.json          # manifest: id, name, entry, capabilities (optional)
  server.mjs           # Node ESM entrypoint, MCP JSON-RPC over stdio
  ...                  # helper modules / DOM scripts / README.md
```

### Adding a new MCP server

1. Create a new top-level folder `<name>-mcp/` (e.g. `weather-mcp/`).
2. Add `plugin.json`:
   ```json
   {
     "id": "weather-mcp",
     "name": "Weather",
     "entry": "server.mjs"
   }
   ```
   Optional `capabilities.webSession` declares a generic browser-session
   capability provided by the host (origin, cookie domain, login URL, UAs,
   env keys). Never put secrets in the manifest.
3. Implement MCP over stdio: `initialize`, `notifications/initialized`,
   `ping`, `tools/list`, `tools/call` (JSON-RPC 2.0, one JSON per line).
4. Prefer zero npm dependencies. NodeMobile-compatible code must avoid
   `child_process`, `npx`, native addons, `Intl` and WebAssembly; `node:crypto`
   and `fetch` are available.
5. Add `<name>-mcp/README.md` with tools, env/debug hooks, limitations and
   security notes.

## Runtime requirements

- Node.js 24+ (including the embedded NodeMobile runtime in PocketDeep).
- `ozon-mcp` has no npm dependencies.
- Host bridge env for `webSession` plugins: `PLUGIN_BRIDGE_URL` and
  `PLUGIN_BRIDGE_TOKEN` (loopback HTTP with `X-Bridge-Token`). For local mock
  tests `PLUGIN_WEB_ORIGIN` can point to a loopback mock origin (DEBUG only).

## Security

- No cookies, tokens, passwords or account data are stored in this repository.
- Tools that change state (`ozon_cart_add`, `ozon_cart_remove`, checkout/payment
  tools) validate input, verify results and require `confirmation_token` +
  `confirmed: true` for payment actions. Bank PIN/password is always entered by
  the user in the host UI and is never handled by MCP tools.
- Ozon antibot: the plugin uses the host's real web session for login/captcha;
  it does not fabricate random `abt_data`, guess bank credentials or bypass a
  slider captcha. See `ozon-mcp/README.md`.

## Third-party notices

See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). No license file is
included yet; confirm licensing before redistribution.


## Installing in PocketDeep

PocketDeep no longer bundles Ozon MCP. Install plugins from GitHub inside the
app: **Settings → MCP-серверы → Установка из GitHub**, default repository
`https://github.com/and7ey/pocketdeep-mcps`. The app downloads every folder
containing `plugin.json` into `Documents/MCP` and starts it in the embedded
Node.js runtime. Plugins with `capabilities.webSession` (like `ozon-mcp`) are
detected automatically; after installing, open **Settings → Веб-сессия плагина**
to sign in to the site in the visible window.
