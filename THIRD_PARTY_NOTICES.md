# Third-party notices

## `ozon-mcp/account_dom.js`

Adapted from the `ru-marketplace-mcp` project (owner-mode DOM extractor for
Ozon cart/favorites). Preserve the upstream license/attribution when
redistributing.

## Ozon ABT challenge solver (`ozon-mcp/antibot/`)

- Reference behavior and `fp_base` capture:
  https://github.com/kaysvip/ozon-api-fastapi (Python solver + JS reference).
  The upstream repository had no `LICENSE` file at the time of review
  (2026-12-20); confirm licensing/attribution with the author or replace
  `fp_base.json`/ported logic before public redistribution.
- The port uses only Node.js built-in `node:crypto` (no third-party npm
  packages).

## Node.js

`ozon-mcp` runs on Node.js (MIT). The embedded iOS runtime is provided by the
host app (`NodeMobile.xcframework`, Digidem nodejs-mobile 24.20.0-0).
