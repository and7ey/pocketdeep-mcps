#!/usr/bin/env node
/**
 * Ozon MCP server for PocketDeep.
 *
 * Runs inside NodeMobile (worker thread). All Ozon logic lives here:
 *   - direct HTTPS requests (Node fetch) with cookie sync through the generic
 *     native web-session bridge;
 *   - local ABT JS-challenge solver (antibot/) that builds the 32-key
 *     fingerprint, solves PoW and posts /abt/result to obtain abt_data;
 *   - rate limit + cooldown and automatic fallback to in-page WKWebView fetch.
 *
 * Native bridge env (generic plugin host, no Ozon logic in Swift):
 *   PLUGIN_BRIDGE_URL    http://127.0.0.1:<port>
 *   PLUGIN_BRIDGE_TOKEN  shared secret for X-Bridge-Token
 *   PLUGIN_WEB_ORIGIN    DEBUG-only loopback mock origin override
 *
 * Tools (read-only):
 *   ozon_search, ozon_card, ozon_reviews  — Ozon composer-api (direct, then WebKit fallback)
 *   ozon_cart, ozon_favorites             — rendered DOM extraction from the user's Ozon session
 *   ozon_session_status                   — login, direct/antibot state, WebKit page state
 */
import readline from "node:readline";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  REVIEW_SORTS,
  parseCardPayload,
  parseReviewPage,
  parseSearchPayload,
} from "./parse.mjs";
import {
  BASELINE_PROFILE,
  isCaptchaChallenge,
  isJsChallenge,
  navHeaders,
  solveChallenge,
} from "./antibot/index.mjs";

const BRIDGE_URL = (process.env.PLUGIN_BRIDGE_URL || "").replace(/\/+$/, "");
const BRIDGE_TOKEN = process.env.PLUGIN_BRIDGE_TOKEN || "";
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNT_DOM_RAW = fs.readFileSync(path.join(PLUGIN_DIR, "account_dom.js"), "utf8");
const ORDERS_LIST_DOM = fs.readFileSync(path.join(PLUGIN_DIR, "orders_list_dom.js"), "utf8");
const ORDERS_DETAILS_DOM = fs.readFileSync(path.join(PLUGIN_DIR, "orders_details_dom.js"), "utf8");
const CHECKOUT_DOM = fs.readFileSync(path.join(PLUGIN_DIR, "checkout_dom.js"), "utf8");
// In-memory cache of the full archive scan (all year filters). Holds only
// order-list metadata from the owner's session; never written to disk.
const ORDERS_HISTORY_TTL_MS = 120000;
let ordersHistoryCache = null;
const WEB_ORIGIN = (process.env.PLUGIN_WEB_ORIGIN || "https://www.ozon.ru").replace(/\/+$/, "");
const ACCOUNT_DOM = WEB_ORIGIN === "https://www.ozon.ru"
  ? ACCOUNT_DOM_RAW
  : ACCOUNT_DOM_RAW.split("https://www.ozon.ru").join(WEB_ORIGIN);

// Ozon web endpoints and anti-bot tuning (all plugin-side).
const PAGE_FETCH_PATH = "/api/composer-api.bx/page/json/v2";
const ACTION_PATH = "/api/composer-api.bx/_action/";
const ABT_RESULT_PATH = "/abt/result";
const DIRECT_ENABLED = process.env.PLUGIN_DIRECT !== "0";
const DIRECT_MIN_GAP_MS = (() => {
  const raw = Number(process.env.PLUGIN_DIRECT_MIN_GAP_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 60_000) : 2500;
})();
const DIRECT_DEFAULT_COOLDOWN_SEC = 180;
const DIRECT_MAX_COOLDOWN_SEC = 900;
const IS_LOCAL_MOCK = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(WEB_ORIGIN);

const directState = {
  lastRequestAt: 0,
  cooldownUntil: 0,
  lastReason: null,
  lastStatus: null,
  lastChallengeKind: null,
  lastSolve: null,
  stats: {
    direct_ok: 0,
    direct_failed: 0,
    webkit: 0,
    challenges_solved: 0,
    challenges_failed: 0,
    cooldowns: 0,
  },
};

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
let initialized = false;

class OzonError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function bridge(pathname, method = "GET", body) {
  if (!BRIDGE_URL) {
    throw new OzonError("ozon_bridge_unavailable", "Ozon-мост приложения недоступен (PLUGIN_BRIDGE_URL не задан).");
  }
  let response;
  try {
    response = await fetch(BRIDGE_URL + pathname, {
      method,
      headers: {
        "x-bridge-token": BRIDGE_TOKEN,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    throw new OzonError("ozon_bridge_unavailable", `Не удалось обратиться к Ozon-мосту: ${error?.message || error}`);
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    throw new OzonError("ozon_bridge_unavailable", `Ozon-мост вернул HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new OzonError(payload.code || "ozon_bridge_error", payload.message || payload.error || `HTTP ${response.status}`);
  }
  return payload;
}

function requireString(value, name, max = 1000) {
  if (typeof value !== "string" || !value.trim()) throw new OzonError("bad_request", `${name} must be a non-empty string`);
  const s = value.trim();
  if (s.length > max) throw new OzonError("bad_request", `${name} is too long`);
  return s;
}

function optionalInt(value, name, min, max, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new OzonError("bad_request", `${name} must be an integer ${min}..${max}`);
  return n;
}

function optionalNumber(value, name, min, max, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new OzonError("bad_request", `${name} must be a number ${min}..${max}`);
  return n;
}

function optionalStringList(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim() || v.length > 120)) {
    throw new OzonError("bad_request", `${name} must be an array of non-empty strings`);
  }
  if (value.length > 20) throw new OzonError("bad_request", `${name} has too many entries`);
  return value.map((v) => v.trim());
}

function canonicalProductPath(input) {
  const raw = requireString(input, "sku_or_path");
  if (/^\d{1,17}$/.test(raw)) return `/product/${raw}/`;
  let pathname = raw;
  if (/^https?:\/\//i.test(raw)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new OzonError("bad_request", "invalid Ozon URL");
    }
    if (!["ozon.ru", "www.ozon.ru"].includes(u.hostname.toLowerCase()) || u.username || u.password) {
      throw new OzonError("bad_request", "URL must be on ozon.ru");
    }
    pathname = u.pathname;
  }
  const m = pathname.match(/^\/product\/(?:[^/?#]*-)?(\d+)\/?(?:[?#].*)?$/);
  if (!m) throw new OzonError("bad_request", "Pass a numeric SKU, /product/<digits>/ path or full ozon.ru product URL");
  return `/product/${m[1]}/`;
}

function productIdFromPath(p) {
  const m = p.match(/^\/product\/(\d+)\/$/);
  return m ? m[1] : null;
}


function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Global pacing slot for every Ozon-bound request (direct, WebKit fetch, navigation). */
async function paceOzonRequest() {
  const wait = DIRECT_MIN_GAP_MS - (Date.now() - directState.lastRequestAt);
  if (wait > 0) await sleep(wait);
  directState.lastRequestAt = Date.now();
}

function getSetCookieHeaders(response) {
  if (typeof response.headers.getSetCookie === "function") return response.headers.getSetCookie();
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

function directStateLabel() {
  if (!DIRECT_ENABLED) return "disabled";
  const left = directState.cooldownUntil - Date.now();
  if (left > 0) {
    return `cooldown(${Math.ceil(left / 1000)}s,${directState.lastReason || "blocked"})`;
  }
  return "ready";
}

function setDirectCooldown(seconds, reason, status = null) {
  const bounded = Math.min(DIRECT_MAX_COOLDOWN_SEC, Math.max(1, Math.round(Number(seconds) || DIRECT_DEFAULT_COOLDOWN_SEC)));
  directState.cooldownUntil = Date.now() + bounded * 1000;
  directState.lastReason = reason;
  directState.lastStatus = status;
  directState.stats.cooldowns += 1;
  return bounded;
}

function isAllowedDirectURL(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (IS_LOCAL_MOCK) {
    const origin = new URL(WEB_ORIGIN);
    return url.protocol === "http:" && url.host === origin.host;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return host === "ozon.ru" || host.endsWith(".ozon.ru");
}

async function sessionCookies() {
  try {
    const payload = await bridge("/cookies");
    return Array.isArray(payload.cookies) ? payload.cookies : [];
  } catch {
    return [];
  }
}

function cookieMatchesURL(cookie, url) {
  if (!cookie || !cookie.name || typeof cookie.value !== "string") return false;
  const nowSec = Date.now() / 1000;
  if (cookie.expiresAt && cookie.expiresAt <= nowSec) return false;
  const host = url.hostname.toLowerCase();
  const domain = String(cookie.domain || "").toLowerCase().replace(/^\./, "");
  if (domain && host !== domain && !host.endsWith("." + domain)) return false;
  if (cookie.secure && url.protocol !== "https:") return false;
  const cookiePath = cookie.path || "/";
  if (cookiePath !== "/" && !url.pathname.startsWith(cookiePath)) return false;
  return true;
}

function cookieHeaderFrom(cookies, url) {
  const target = url instanceof URL ? url : new URL(String(url));
  return cookies
    .filter((c) => cookieMatchesURL(c, target))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

async function storeSessionCookies(url, setCookies) {
  if (!setCookies || !setCookies.length) return;
  try {
    await bridge("/cookies", "POST", { url, set_cookie: setCookies });
  } catch {
    // Cookie sync failure is not fatal for the current request.
  }
}

/** Build the web-client request headers tied to the fingerprint profile. */
function webHeaders(extra = {}) {
  return {
    accept: "application/json",
    "accept-language": "ru-RU,ru;q=0.9,en;q=0.8",
    "cache-control": "no-cache",
    "content-type": "application/json",
    pragma: "no-cache",
    priority: "u=1, i",
    referer: `${WEB_ORIGIN}/`,
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
    "x-o3-app-name": "dweb_client",
    ...navHeaders(BASELINE_PROFILE),
    ...extra,
  };
}

/** Headers for the in-page WKWebView fallback fetch. */
function pageFetchHeaders() {
  return {
    accept: "application/json, text/plain, */*",
    "x-o3-app-name": "dweb_client",
    "x-o3-app-version": "release_2-7-1",
    "x-o3-page-type": "detail",
  };
}

async function directFetchWithRedirects({ method, path, headers, body, maxRedirects = 3 }) {
  let currentUrl = WEB_ORIGIN + path;
  if (!isAllowedDirectURL(currentUrl)) return { status: 0, url: currentUrl, text: "", error: "bad_url" };
  let currentMethod = method;
  let currentBody = body;
  const initialCookies = cookieHeaderFrom(await sessionCookies(), currentUrl);
  let currentHeaders = { ...headers };
  if (initialCookies) currentHeaders.cookie = initialCookies;

  let paced = false;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!paced) {
      await paceOzonRequest();
      paced = true;
    }
    let response;
    try {
      response = await fetch(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentMethod === "GET" || currentMethod === "HEAD" ? undefined : currentBody,
        redirect: "manual",
        signal: AbortSignal.timeout(25000),
      });
    } catch (error) {
      return { status: 0, url: currentUrl, text: "", error: String(error?.message || error) };
    }
    const setCookies = getSetCookieHeaders(response);
    if (setCookies.length) await storeSessionCookies(response.url || currentUrl, setCookies);

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      try { await response.arrayBuffer(); } catch {}
      if (!location || hop === maxRedirects) {
        return { status: response.status, url: currentUrl, text: "", setCookies, error: location ? "too_many_redirects" : "redirect_without_location" };
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch {
        return { status: response.status, url: currentUrl, text: "", setCookies, error: "bad_redirect" };
      }
      if (!isAllowedDirectURL(nextUrl)) {
        return { status: response.status, url: currentUrl, text: "", setCookies, error: "redirect_host_not_allowed" };
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === "POST")) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      currentUrl = nextUrl;
      const cookies = cookieHeaderFrom(await sessionCookies(), currentUrl);
      currentHeaders = { ...headers };
      if (cookies) currentHeaders.cookie = cookies;
      continue;
    }

    const text = await response.text();
    return { status: response.status, url: response.url || currentUrl, text, setCookies };
  }
  return { status: 0, url: currentUrl, text: "", error: "too_many_redirects" };
}

/** Rate-limited direct request (global min gap between any direct calls). */
async function pacedDirectRequest({ method, path, headers, body }) {
  return directFetchWithRedirects({ method, path, headers, body });
}

function classifyBlockedResponse(response) {
  if (isJsChallenge(response.text)) return { reason: "js_challenge" };
  if (isCaptchaChallenge(response.text)) return { reason: "captcha", timeoutSec: DIRECT_DEFAULT_COOLDOWN_SEC };
  let json = null;
  try { json = JSON.parse(response.text); } catch {}
  if (json && typeof json === "object") {
    const timeout = Number(json.timeoutSec);
    const timeoutSec = Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
    if (json.blockURL) return { reason: "blockURL", timeoutSec };
    if (json.challengeURL) return { reason: "challengeURL", timeoutSec };
    if (json.captchaURL) return { reason: "captchaURL", timeoutSec, human: true };
    if (json.incidentId) return { reason: "incident", timeoutSec };
  }
  if (response.status === 429) return { reason: "rate_limited", timeoutSec: 60 };
  return { reason: "blocked", timeoutSec: DIRECT_DEFAULT_COOLDOWN_SEC };
}

function getErrorMessage(error) {
  return String(error?.message || error || "unknown error").slice(0, 240);
}

/**
 * Solve a 403 ABT JS challenge page locally and POST /abt/result.
 * The returned abt_data cookie is persisted into the native cookie store,
 * so the next request can succeed. Never logs token/fp values.
 */
async function solveAndSubmitChallenge(challengeResponse) {
  const started = Date.now();
  try {
    const solved = await solveChallenge(challengeResponse.text, challengeResponse.url);
    const submit = await pacedDirectRequest({
      method: "POST",
      path: ABT_RESULT_PATH,
      headers: webHeaders({
        origin: WEB_ORIGIN,
        referer: challengeResponse.url,
        accept: "application/json",
      }),
      body: JSON.stringify(solved.payload),
    });
    const ok = submit.status >= 200 && submit.status < 400;
    directState.lastSolve = {
      ok,
      at: new Date().toISOString(),
      status: submit.status,
      total_ms: Date.now() - started,
      pow_ms: solved.pow_ms,
      browser_2: solved.browser_2,
      external_script: solved.external_script,
      error: ok ? null : getErrorMessage(submit.error || `HTTP ${submit.status}`),
    };
    if (ok) directState.stats.challenges_solved += 1;
    else directState.stats.challenges_failed += 1;
    return { ok };
  } catch (error) {
    directState.lastSolve = {
      ok: false,
      at: new Date().toISOString(),
      total_ms: Date.now() - started,
      error: getErrorMessage(error),
    };
    directState.stats.challenges_failed += 1;
    return { ok: false };
  }
}

/**
 * Direct API attempt for one GET/POST. Returns {status,url,text} on HTTP 200
 * after at most one solve+retry; null means fallback to WebKit is required.
 */
async function directRequest({ method, path, headers, body }) {
  if (!DIRECT_ENABLED) return null;
  if (Date.now() < directState.cooldownUntil) return null;

  let response = await pacedDirectRequest({ method, path, headers, body });
  if (response.status === 403 && isJsChallenge(response.text)) {
    directState.lastChallengeKind = "js_challenge";
    const solved = await solveAndSubmitChallenge(response);
    if (!solved.ok) {
      const info = classifyBlockedResponse(response);
      setDirectCooldown(info.timeoutSec ?? DIRECT_DEFAULT_COOLDOWN_SEC, "challenge_failed", response.status);
      directState.stats.direct_failed += 1;
      return null;
    }
    // Retry once with the fresh abt_data cookie from the native cookie store.
    response = await pacedDirectRequest({ method, path, headers, body });
  }

  if (response.status === 200 && !isJsChallenge(response.text) && !isCaptchaChallenge(response.text)) {
    directState.lastStatus = 200;
    directState.stats.direct_ok += 1;
    return response;
  }

  // 401 = no login; don't poison cooldown, just fall back to WebKit.
  if (response.status === 401) {
    directState.stats.direct_failed += 1;
    return null;
  }

  const info = classifyBlockedResponse(response);
  directState.lastChallengeKind = info.reason;
  if (response.status === 403 || response.status === 429 || info.human || info.reason !== "blocked") {
    setDirectCooldown(info.timeoutSec ?? DIRECT_DEFAULT_COOLDOWN_SEC, info.reason, response.status || null);
  }
  directState.stats.direct_failed += 1;
  return null;
}

async function canUseDirect() {
  if (!DIRECT_ENABLED) return false;
  if (IS_LOCAL_MOCK) return true;
  try {
    const status = await bridge("/status");
    return Boolean(status.logged_in);
  } catch {
    return false;
  }
}

async function fetchComposerDirect(composerPath) {
  const encoded = encodeURIComponent(composerPath).split("%2F").join("/");
  const path = `${PAGE_FETCH_PATH}?url=${encoded}`;
  const response = await directRequest({ method: "GET", path, headers: webHeaders() });
  if (!response) return null;
  let payload;
  try {
    payload = JSON.parse(response.text);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || typeof payload.widgetStates !== "object") return null;
  return { payload, tier: "direct" };
}

function parseBridgeFetchResult(result, expectedTier) {
  const tier = result.tier || expectedTier;
  if (result.offline || result.error === "web_session_offline") {
    throw new OzonError("ozon_offline", result.message || "Нет доступа к ozon.ru. Проверьте интернет/VPN; Ozon режет VPN и датацентровые сети.");
  }
  if (result.timeout || result.error === "timeout") {
    throw new OzonError("ozon_timeout", result.message || "Ozon не ответил вовремя (timeout). Повторите запрос.");
  }
  if (result.blocked || result.human || result.error === "needs_human") {
    throw new OzonError(
      "antibot_blocked",
      result.message || "Ozon показал проверку/блокировку. Откройте экран входа в настройках приложения и пройдите проверку или войдите в аккаунт.",
    );
  }
  if (result.status === 401 || result.status === 403) {
    throw new OzonError("antibot_blocked", `Ozon вернул HTTP ${result.status} (антибот/доступ ограничен). Пройдите проверку на экране входа в настройках приложения.`);
  }
  if (result.status === 429) throw new OzonError("rate_limited", "Ozon ограничил частоту запросов; повторите позже.");
  if (result.status !== 200) throw new OzonError("upstream_error", `Ozon вернул HTTP ${result.status}`);
  let payload;
  try {
    payload = JSON.parse(result.text);
  } catch {
    throw new OzonError("parse_error", "Ozon вернул не JSON (возможно, страница проверки).");
  }
  if (!payload || typeof payload !== "object" || typeof payload.widgetStates !== "object") {
    throw new OzonError("parse_error", "В ответе Ozon нет widgetStates (изменился формат страницы).");
  }
  return { payload, tier };
}

async function fetchComposer(composerPath) {
  if (await canUseDirect()) {
    const direct = await fetchComposerDirect(composerPath);
    if (direct) return direct;
  }
  directState.stats.webkit += 1;
  await paceOzonRequest();
  const result = await bridge("/fetch", "POST", {
    path: composerPath,
    fetch_path: PAGE_FETCH_PATH,
    headers: pageFetchHeaders(),
  });
  return parseBridgeFetchResult(result, "webkit");
}

async function toolSearch(args) {
  const query = requireString(args.query, "query", 200);
  const page = optionalInt(args.page, "page", 1, 10, 1);
  const limit = optionalInt(args.limit, "limit", 1, 30, 30);
  const params = new URLSearchParams({ text: query, page: String(page) });
  const { payload, tier } = await fetchComposer(`/search/?${params.toString()}`);
  const parsed = parseSearchPayload(payload);
  const items = parsed.items.slice(0, limit);
  const warnings = [...parsed.warnings];
  if (parsed.items.length > items.length) warnings.push(`info:truncated: ${parsed.items.length} parsed, ${items.length} returned`);
  return {
    status: "success",
    query,
    page,
    tier_used: tier,
    count: items.length,
    parsed_count: parsed.items.length,
    truncated: parsed.items.length > items.length,
    items,
    warnings,
  };
}

async function toolCard(args) {
  const productPath = canonicalProductPath(args.sku_or_path);
  const { payload, tier } = await fetchComposer(productPath);
  const card = parseCardPayload(payload);
  const warnings = [];
  if (!card.title) warnings.push("title_missing");
  if (card.price === null || card.price === undefined) warnings.push("price_missing");
  return {
    status: "success",
    url: `https://www.ozon.ru${productPath}`,
    tier_used: tier,
    ...card,
    warnings,
  };
}

async function toolReviews(args) {
  const limit = optionalInt(args.limit, "limit", 1, 100, 20);
  const sortRaw = String(args.sort ?? "recent").trim().toLowerCase();
  const sort = REVIEW_SORTS[sortRaw] ?? sortRaw;
  if (!["usefulness_desc", "score_desc", "score_asc"].includes(sort)) {
    throw new OzonError("bad_request", "sort must be recent|best|worst");
  }
  const productPath = canonicalProductPath(args.sku_or_path);
  const sku = productIdFromPath(productPath);
  const requestedId = Number(sku);
  let nextPath = sort === "usefulness_desc" ? `/product/${sku}/reviews/` : `/product/${sku}/reviews/?sort=${sort}`;
  let tierUsed = "webkit";
  const collected = [];
  const seen = new Set();
  let pages = 0;
  let partial = false;
  let stopReason = null;
  let lastError = null;
  let ratingScore = null;
  let reviewsCount = null;
  let distribution = {};
  const poolVariants = {};
  const maxPages = 10;
  while (nextPath && collected.length < limit && pages < maxPages) {
    let result;
    try {
      const fetched = await fetchComposer(nextPath);
      tierUsed = fetched.tier;
      result = parseReviewPage(fetched.payload, sku, requestedId);
    } catch (error) {
      if (!collected.length) throw error;
      partial = true;
      stopReason = error.code || "error";
      lastError = { type: stopReason, message: String(error.message || error).slice(0, 200) };
      break;
    }
    pages += 1;
    if (pages === 1) {
      ratingScore = result.rating_score;
      reviewsCount = result.reviews_count;
      distribution = result.distribution;
    }
    Object.assign(poolVariants, result.pool_variants);
    for (const review of result.reviews) {
      if (collected.length >= limit) break;
      const key = `${review.date}|${review.text}|${review.positive}|${review.negative}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push(review);
    }
    if (result.bad_next_button) {
      partial = true;
      stopReason = "invalid_next_button";
      lastError = { type: "invalid_next_button" };
      nextPath = null;
    } else if (result.next_path && collected.length < limit) {
      nextPath = result.next_path;
    } else {
      nextPath = null;
    }
  }
  if (nextPath && pages >= maxPages && collected.length < limit) {
    partial = true;
    stopReason = "max_pages";
  }
  const own = collected.filter((r) => r.item_id === requestedId).length;
  const warnings = [];
  if (partial) warnings.push(`partial: ${stopReason || "stopped early"}`);
  if (collected.length && own === 0) warnings.push("own_reviews: 0 reviews have item_id equal to requested SKU (pool shared across variants)");
  else if (collected.length && own < collected.length) warnings.push(`own_reviews: ${own}/${collected.length} reviews have item_id equal to requested SKU (others are pool reviews from variants; see item_id)`);
  return {
    status: "success",
    url: `https://www.ozon.ru/product/${sku}/reviews/`,
    tier_used: tierUsed,
    sort,
    rating_score: ratingScore,
    reviews_count: reviewsCount,
    distribution,
    pages_fetched: pages,
    returned: collected.length,
    requested_limit: limit,
    partial,
    stop_reason: stopReason,
    last_error: lastError,
    requested_item_id: Number.isSafeInteger(requestedId) ? requestedId : null,
    own_reviews: own,
    pool_variants: poolVariants,
    reviews: collected,
    warnings,
  };
}

function accountOutcome(result) {
  if (!result || typeof result !== "object") return result;
  if (result.status === "needs_login") {
    return {
      status: "needs_login",
      message: "Нужен вход в Ozon. Откройте Settings → «Веб-сессия плагина» → «Открыть Ozon» в приложении, войдите в аккаунт и повторите.",
    };
  }
  if (result.status === "needs_human") {
    return {
      status: "needs_human",
      message: "Ozon просит проверку/капчу. Откройте Settings → «Веб-сессия плагина» → «Открыть Ozon» и пройдите проверку, затем повторите.",
    };
  }
  if (result.status === "unavailable") {
    return {
      status: "unavailable",
      message: "Ozon не показал данные страницы (возможно, нужен вход, проверка или страница ещё загружается). Откройте Settings → «Веб-сессия плагина» → «Открыть Ozon».",
    };
  }
  return result;
}

async function domTool(pagePath, action, page, limit) {
  await paceOzonRequest();
  const nav = await bridge("/navigate", "POST", { path: pagePath });
  if (!nav.ok) {
    if (nav.blocked) {
      return accountOutcome({ status: nav.human ? "needs_human" : "needs_login", title: nav.title, url: nav.url });
    }
    if (nav.offline) throw new OzonError("ozon_offline", nav.message || "Нет доступа к ozon.ru. Проверьте интернет/VPN.");
    if (nav.timeout) throw new OzonError("ozon_timeout", nav.message || "Ozon не ответил вовремя (timeout). Повторите запрос.");
    throw new OzonError("navigation_failed", nav.message || nav.error || "Не удалось открыть страницу Ozon");
  }
  const skip = (page - 1) * limit;
  const evaluated = await bridge("/eval", "POST", {
    script: ACCOUNT_DOM,
    arguments: { action, skip, limit },
  });
  const result = accountOutcome(evaluated.result);
  const base = { status: result?.status || "unknown", page, limit, tier_used: "webkit" };
  if (result && typeof result === "object" && result.status === "ok") {
    return { ...base, ...result, page, limit };
  }
  if (result && typeof result === "object") {
    return { ...base, ...result };
  }
  return { ...base, raw: result };
}

async function toolCart(args) {
  const page = optionalInt(args.page, "page", 1, 10, 1);
  const limit = optionalInt(args.limit, "limit", 1, 100, 50);
  return domTool("/cart/", "cart", page, limit);
}

async function toolFavorites(args) {
  const page = optionalInt(args.page, "page", 1, 10, 1);
  const limit = optionalInt(args.limit, "limit", 1, 100, 50);
  const result = await domTool("/my/favorites/", "favorites", page, limit);
  if (result && result.status === "ok") {
    // Favorites have no reliable total counter: false end is unknown (null),
    // true means the page was truncated by limit.
    result.has_more = result.truncated ? true : null;
  }
  return result;
}

function normalizeOrderSearch(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/(январ|феврал|март|апрел|май|мая|июн|июл|август|сентябр|октябр|ноябр|декабр)[а-я]*/g, (m, stem) => (stem === "мая" ? "май" : stem))
    .replace(/\s+/g, " ")
    .trim();
}

function orderSearchRecord(order) {
  const haystack = normalizeOrderSearch([
    order.order_number || "",
    order.grouped ? "групповой заказ без номера" : "",
    order.status_line || "",
    order.status || "",
    order.date_text || "",
    order.date_iso || "",
    order.order_year || "",
    order.delivery || "",
    (order.prices || []).join(" "),
    order.total || "",
    order.text || "",
  ].join(" | "));
  return {
    haystack,
    compact: haystack.replace(/[\s\u00a0₽|]/g, ""),
  };
}

function publicOrderCard(order) {
  const {key, text, date_ts, ...rest} = order;
  return rest;
}

async function fetchOrdersHistory({year = null, refresh = false} = {}) {
  const now = Date.now();
  if (!refresh && ordersHistoryCache && now - ordersHistoryCache.at < ORDERS_HISTORY_TTL_MS) {
    if (!year || ordersHistoryCache.data.years_scanned?.includes(year)) {
      return {listResult: ordersHistoryCache.data, cached: true, cacheAge: Math.floor((now - ordersHistoryCache.at) / 1000)};
    }
  }
  await paceOzonRequest();
  const nav = await bridge("/navigate", "POST", { path: "/my/orderlist/" });
  if (!nav.ok) {
    if (nav.blocked) {
      return {outcome: accountOutcome({ status: nav.human ? "needs_human" : "needs_login", title: nav.title, url: nav.url })};
    }
    if (nav.offline) throw new OzonError("ozon_offline", nav.message || "Нет доступа к ozon.ru. Проверьте интернет/VPN.");
    if (nav.timeout) throw new OzonError("ozon_timeout", nav.message || "Ozon не ответил вовремя (timeout). Повторите запрос.");
    throw new OzonError("navigation_failed", nav.message || nav.error || "Не удалось открыть список заказов Ozon");
  }
  const evaluated = await bridge("/eval", "POST", {
    script: ORDERS_LIST_DOM,
    arguments: year ? { year } : {},
  });
  const listResult = evaluated.result;
  if (!listResult || listResult.status !== "ok") {
    return {outcome: accountOutcome({ status: listResult?.status || "unavailable" })};
  }
  if (!year) {
    ordersHistoryCache = {at: Date.now(), data: listResult};
  }
  return {listResult, cached: false, cacheAge: 0};
}

async function toolOrders(args) {
  const limit = optionalInt(args.limit, "limit", 1, 100, 20);
  const page = optionalInt(args.page, "page", 1, 100, null);
  const offset = args.offset !== undefined && args.offset !== null && args.offset !== ""
    ? optionalInt(args.offset, "offset", 0, 10000, 0)
    : (page !== null ? (page - 1) * limit : 0);
  const year = args.year !== undefined && args.year !== null && args.year !== ""
    ? optionalInt(args.year, "year", 2010, 2100, null)
    : null;
  const includeItems = args.include_items !== false && args.include_details !== false;
  const countOnly = args.count_only === true;
  const refresh = args.refresh === true;
  const rawQuery = typeof args.query === "string" && args.query.trim()
    ? args.query.trim()
    : (typeof args.product_query === "string" && args.product_query.trim() ? args.product_query.trim() : "");
  if (rawQuery.length > 200) throw new OzonError("bad_request", "query is too long (max 200)");
  const query = normalizeOrderSearch(rawQuery);
  const queryCompact = query.replace(/[\s\u00a0₽]/g, "");
  const queryTerms = query.split(/\s+/).filter(Boolean);

  const fetched = await fetchOrdersHistory({year, refresh});
  if (fetched.outcome) return fetched.outcome;
  const listResult = fetched.listResult;
  const warnings = [];
  const allOrders = Array.isArray(listResult.orders) ? listResult.orders : [];
  const yearsAvailable = Array.isArray(listResult.years_available) ? listResult.years_available : [];
  const yearsScanned = Array.isArray(listResult.years_scanned) ? listResult.years_scanned : [];

  let filtered = year ? allOrders.filter((order) => Number(order.order_year) === year) : allOrders.slice();
  if (query) {
    filtered = filtered.filter((order) => {
      const record = orderSearchRecord(order);
      if (queryTerms.every((term) => record.haystack.includes(term) || record.compact.includes(term))) return true;
      return queryCompact.length > 0 && record.compact.includes(queryCompact);
    });
    if (!filtered.length) warnings.push("no_matches_for_query_in_order_list");
  }
  filtered.sort((a, b) => (Number(b.date_ts) || 0) - (Number(a.date_ts) || 0));

  const uniqueNumbers = [];
  const seenNumbers = new Set();
  for (const order of filtered) {
    if (order.order_number && !seenNumbers.has(order.order_number)) {
      seenNumbers.add(order.order_number);
      uniqueNumbers.push(order.order_number);
    }
  }
  const coverage = {
    scope: year ? `year:${year}` : (query ? "full_history_query" : "full_history"),
    years_available: yearsAvailable,
    years_scanned: yearsScanned,
    all_years_scanned: !year && yearsAvailable.length > 0 && yearsAvailable.every((y) => yearsScanned.includes(y)),
    cards_collected: allOrders.length,
    grouped_cards: allOrders.filter((order) => order.grouped).length,
    search_fields: query ? ["order_number", "date", "status", "delivery", "sum", "year"] : undefined,
  };

  if (countOnly) {
    return {
      status: "success",
      tier_used: "webkit",
      count_only: true,
      total_orders: filtered.length,
      orders_seen: allOrders.length,
      unique_order_numbers: uniqueNumbers.length,
      matching_orders: filtered.length,
      total_collected: allOrders.length,
      year: year ?? undefined,
      query: rawQuery || undefined,
      coverage,
      cached: fetched.cached,
      cache_age_seconds: fetched.cacheAge,
      warnings,
    };
  }

  const pageOrders = filtered.slice(offset, offset + limit);
  const hasMore = offset + pageOrders.length < filtered.length;
  let latestOrder = null;
  if (includeItems && offset === 0 && pageOrders.length) {
    const firstWithNumber = pageOrders.find((order) => order.order_number);
    if (firstWithNumber) {
      await paceOzonRequest();
      const detailsNav = await bridge("/navigate", "POST", {
        path: `/my/orderdetails/?orderNumber=${encodeURIComponent(firstWithNumber.order_number)}`,
      });
      if (detailsNav.ok) {
        const detailsEval = await bridge("/eval", "POST", { script: ORDERS_DETAILS_DOM, arguments: {} });
        if (detailsEval.result?.status === "ok") {
          latestOrder = detailsEval.result;
        } else {
          warnings.push("latest_order_details_unavailable");
        }
      } else {
        warnings.push("latest_order_navigation_failed");
      }
    }
  }

  return {
    status: "success",
    tier_used: "webkit",
    count: pageOrders.length,
    offset,
    limit,
    total_orders: filtered.length,
    total_matched: filtered.length,
    total_collected: allOrders.length,
    unique_order_numbers: uniqueNumbers.length,
    has_more: hasMore,
    next_offset: hasMore ? offset + pageOrders.length : null,
    year: year ?? undefined,
    query: rawQuery || undefined,
    coverage,
    cached: fetched.cached,
    cache_age_seconds: fetched.cacheAge,
    orders: pageOrders.map(publicOrderCard),
    latest_order: latestOrder,
    warnings,
  };
}


// ============================================================================
// Extended catalog tools: multi-page search, smart search, background jobs
// ============================================================================

async function fetchSearchPage(query, page) {
  const params = new URLSearchParams({ text: query, page: String(page) });
  const { payload, tier } = await fetchComposer(`/search/?${params.toString()}`);
  const parsed = parseSearchPayload(payload);
  return {
    items: parsed.items,
    parsed_count: parsed.items.length,
    warnings: parsed.warnings,
    tier,
  };
}

async function toolSearchPages(args) {
  const query = requireString(args.query, "query", 200);
  const page = optionalInt(args.page, "page", 1, 10, 1);
  const pages = optionalInt(args.pages, "pages", 1, 10, 3);
  const limit = optionalInt(args.limit, "limit", 1, 30, 30);
  if (page + pages - 1 > 10) throw new OzonError("bad_request", "page + pages must stay within pages 1..10");
  const seen = new Set();
  const items = [];
  const summaries = [];
  const warnings = [];
  let partial = false;
  let reason = null;
  let nextPage = null;
  let tierUsed = "webkit";
  for (let p = page; p < page + pages; p++) {
    let data;
    try {
      data = await fetchSearchPage(query, p);
    } catch (error) {
      partial = true;
      reason = error instanceof OzonError ? error.code : "page_unavailable";
      nextPage = p;
      warnings.push(`partial: page ${p} failed (${reason})`);
      break;
    }
    tierUsed = data.tier;
    const fresh = [];
    for (const item of data.items) {
      if (!item.sku || seen.has(item.sku)) continue;
      seen.add(item.sku);
      fresh.push(item);
    }
    const pageItems = fresh.slice(0, limit);
    items.push(...pageItems);
    summaries.push({
      page: p,
      added: pageItems.length,
      parsed_count: data.parsed_count,
      truncated: fresh.length > pageItems.length,
      tier: data.tier,
    });
    warnings.push(...data.warnings.map((w) => `page ${p}: ${w}`));
    if (data.parsed_count === 0 && p < page + pages - 1) {
      partial = true;
      reason = "empty_page";
      nextPage = p + 1;
      break;
    }
  }
  return {
    status: partial && items.length ? "partial" : "success",
    query,
    page,
    pages_requested: pages,
    pages: summaries,
    tier_used: tierUsed,
    count: items.length,
    items,
    partial,
    reason,
    next_page: nextPage,
    warnings,
  };
}

function parseVolumeMl(title) {
  const s = String(title || "").toLowerCase().replace(/\u00a0/gu, " ");
  if (/(\d+(?:[.,]\d+)?)\s*(?:и|\+)\s*(\d+(?:[.,]\d+)?)\s*(мл|ml|л|l)\b/u.test(s)) return null;
  const values = [...s.matchAll(/(\d+(?:[.,]\d+)?)\s*(мл|ml|л|l)\b/gu)].map((m) => {
    const n = Number(m[1].replace(",", "."));
    return m[2] === "л" || m[2] === "l" ? n * 1000 : n;
  });
  const unique = [...new Set(values)];
  if (unique.length !== 1) return null;
  return unique[0];
}

function compileTerm(term) {
  return String(term)
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*"))
    .join("|");
}

function validateSmartSearchArgs(args) {
  const query = requireString(args.query, "query", 200);
  const modeRaw = String(args.mode ?? "auto").trim().toLowerCase();
  if (!["auto", "fast", "standard", "deep"].includes(modeRaw)) {
    throw new OzonError("bad_request", "mode must be auto|fast|standard|deep");
  }
  const page = optionalInt(args.page, "page", 1, 100, 1);
  if (args.pages !== undefined && args.max_pages !== undefined) {
    throw new OzonError("bad_request", "pages and max_pages cannot be used together");
  }
  const pagesArg = args.pages !== undefined ? optionalInt(args.pages, "pages", 1, 100, 1) : null;
  let maxPagesArg = args.max_pages !== undefined ? optionalInt(args.max_pages, "max_pages", 1, 100, 1) : null;
  if (modeRaw === "fast" && maxPagesArg !== null) throw new OzonError("bad_request", "fast mode does not accept max_pages");
  if (modeRaw === "standard" && maxPagesArg !== null && maxPagesArg > 20) throw new OzonError("bad_request", "standard mode max_pages must be <= 20");
  if (modeRaw === "deep" && maxPagesArg !== null && maxPagesArg > 100) throw new OzonError("bad_request", "deep mode max_pages must be <= 100");
  let totalPages;
  if (modeRaw === "auto") totalPages = maxPagesArg ?? pagesArg ?? 1;
  else if (modeRaw === "fast") totalPages = pagesArg ?? 5;
  else if (modeRaw === "standard") totalPages = maxPagesArg ?? pagesArg ?? 20;
  else totalPages = maxPagesArg ?? pagesArg ?? 100;
  if (page + totalPages - 1 > 100) throw new OzonError("bad_request", "page + pages must stay within pages 1..100");

  const minPrice = optionalNumber(args.min_price, "min_price", 0, 1e9, null);
  const maxPrice = optionalNumber(args.max_price, "max_price", 0, 1e9, null);
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) throw new OzonError("bad_request", "min_price must be <= max_price");
  const minVolume = optionalNumber(args.min_volume_ml, "min_volume_ml", 0, 1e6, null);
  const maxVolume = optionalNumber(args.max_volume_ml, "max_volume_ml", 0, 1e6, null);
  if (minVolume !== null && maxVolume !== null && minVolume > maxVolume) {
    throw new OzonError("bad_request", "min_volume_ml must be <= max_volume_ml");
  }
  const minRating = optionalNumber(args.min_rating, "min_rating", 0, 5, null);
  const minReviews = optionalNumber(args.min_reviews, "min_reviews", 0, 1e9, null);
  const requiredTerms = optionalStringList(args.required_terms, "required_terms");
  const excludeTerms = optionalStringList(args.exclude_terms, "exclude_terms");
  const sortRaw = String(args.sort ?? "popular").trim().toLowerCase();
  if (!["popular", "price_asc", "price_desc", "rating", "reviews"].includes(sortRaw)) {
    throw new OzonError("bad_request", "sort must be popular|price_asc|price_desc|rating|reviews");
  }
  const limit = optionalInt(args.limit, "limit", 1, 50, 10);
  const deliveryOn = args.delivery_on === undefined || args.delivery_on === null || args.delivery_on === ""
    ? null
    : String(args.delivery_on).trim().toLowerCase();
  if (deliveryOn && !["today", "tomorrow"].includes(deliveryOn) && !/^\d{4}-\d{2}-\d{2}$/.test(deliveryOn)) {
    throw new OzonError("bad_request", "delivery_on must be today, tomorrow or YYYY-MM-DD");
  }
  if (deliveryOn && /^\d{4}-\d{2}-\d{2}$/.test(deliveryOn)) {
    const d = new Date(deliveryOn + "T00:00:00Z");
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== deliveryOn) {
      throw new OzonError("bad_request", "delivery_on is not a valid date");
    }
  }
  const deliveryMethod = args.delivery_method === undefined || args.delivery_method === null || args.delivery_method === ""
    ? null
    : String(args.delivery_method).trim().toLowerCase();
  if (deliveryMethod && !["courier", "pickup"].includes(deliveryMethod)) {
    throw new OzonError("bad_request", "delivery_method must be courier or pickup");
  }
  const deliveryLabel = args.delivery ? String(args.delivery).trim().toLowerCase() : null;
  if (deliveryLabel && deliveryOn && deliveryLabel !== deliveryOn && !/^(?:today|tomorrow)$/.test(deliveryLabel)) {
    throw new OzonError("bad_request", "conflicting delivery conditions");
  }
  return {
    query, mode: modeRaw, page, totalPages, maxPagesArg, pagesArg, limit,
    filters: {
      minPrice, maxPrice, minVolume, maxVolume, minRating, minReviews,
      requiredTerms, excludeTerms, deliveryOn, deliveryMethod,
    },
    sort: sortRaw,
  };
}

function matchesSmartFilters(item, f) {
  const title = String(item.title || "").toLowerCase();
  for (const term of f.requiredTerms) {
    if (!new RegExp(compileTerm(term), "iu").test(title)) return false;
  }
  for (const term of f.excludeTerms) {
    if (new RegExp(compileTerm(term), "iu").test(title)) return false;
  }
  if (f.minVolume !== null || f.maxVolume !== null) {
    const volume = parseVolumeMl(item.title);
    if (volume === null) return false;
    if (f.minVolume !== null && volume < f.minVolume) return false;
    if (f.maxVolume !== null && volume > f.maxVolume) return false;
  }
  if (f.minPrice !== null || f.maxPrice !== null) {
    if (item.price === null || item.price === undefined) return false;
    if (f.minPrice !== null && item.price < f.minPrice) return false;
    if (f.maxPrice !== null && item.price > f.maxPrice) return false;
  }
  if (f.minRating !== null && (item.rating === null || item.rating === undefined || item.rating < f.minRating)) return false;
  if (f.minReviews !== null && (item.rating_count === null || item.rating_count === undefined || item.rating_count < f.minReviews)) return false;
  return true;
}

function sortSearchItems(items, sort) {
  const arr = [...items];
  const numAsc = (v) => (v === null || v === undefined ? Number.POSITIVE_INFINITY : v);
  const numDesc = (v) => (v === null || v === undefined ? Number.NEGATIVE_INFINITY : v);
  if (sort === "price_asc") arr.sort((a, b) => numAsc(a.price) - numAsc(b.price));
  else if (sort === "price_desc") arr.sort((a, b) => numDesc(b.price) - numDesc(a.price));
  else if (sort === "rating") arr.sort((a, b) => numDesc(b.rating) - numDesc(a.rating));
  else if (sort === "reviews") arr.sort((a, b) => numDesc(b.rating_count) - numDesc(a.rating_count));
  return arr;
}

const searchJobs = new Map();
let searchJobSeq = 0;
const SEARCH_JOB_TTL_MS = 900_000;

function pruneSearchJobs() {
  const now = Date.now();
  const completed = [];
  for (const [id, job] of searchJobs) {
    if (job.completed_at && now - job.completed_at > SEARCH_JOB_TTL_MS) {
      searchJobs.delete(id);
    } else if (job.done) {
      completed.push(job);
    }
  }
  completed.sort((a, b) => (b.completed_at || 0) - (a.completed_at || 0));
  for (const job of completed.slice(8)) searchJobs.delete(job.id);
}

function getSearchJob(jobId) {
  const id = requireString(jobId, "job_id", 120);
  pruneSearchJobs();
  const job = searchJobs.get(id);
  if (!job) throw new OzonError("job_not_found", "Search job not found or expired");
  return job;
}

function publicJobSummary(job) {
  return {
    job_id: job.id,
    status: job.status,
    query: job.query,
    mode: job.mode,
    page: job.page,
    total_pages: job.total_pages,
    pages_read: job.pages_read,
    tiles_read: job.tiles_read,
    scanned: job.scanned,
    unique: job.unique,
    matched: job.matched,
    progress_percent: job.progress_percent,
    partial: job.partial,
    stop_reason: job.stop_reason,
    next_page: job.next_page,
    pages: job.pages,
    warnings: job.warnings,
    created_at: job.created_at,
    updated_at: job.updated_at,
    completed_at: job.completed_at,
  };
}

async function runSearchJob(job) {
  const seen = new Set();
  const matched = new Map();
  let firstSignature = null;
  let repeated = 0;
  try {
    for (let p = job.page; p < job.page + job.total_pages; p++) {
      if (job.cancelled) {
        job.partial = true;
        job.stop_reason = "cancelled";
        break;
      }
      let data;
      try {
        data = await fetchSearchPage(job.query, p);
      } catch (error) {
        if (job.cancelled) {
          job.partial = true;
          job.stop_reason = "cancelled";
          break;
        }
        job.partial = true;
        const code = error instanceof OzonError ? error.code : "page_unavailable";
        job.stop_reason = code === "antibot_blocked" || code === "rate_limited" ? "cooldown"
          : /timeout|timed out/iu.test(String(error?.message || "")) ? "timeout" : "page_unavailable";
        job.next_page = p;
        job.last_error = { type: code, message: String(error?.message || error).slice(0, 200) };
        break;
      }
      if (job.cancelled) {
        job.partial = true;
        job.stop_reason = "cancelled";
        break;
      }
      if (data.parsed_count === 0) {
        job.partial = true;
        job.stop_reason = "empty_page";
        job.next_page = p;
        break;
      }
      job.pages_read += 1;
      job.tiles_read += data.parsed_count;
      job.scanned += data.parsed_count;
      const sig = data.items.map((i) => i.sku).sort().join(",");
      if (job.pages_read === 1) firstSignature = sig;
      else if (sig === firstSignature) {
        repeated += 1;
        if (repeated >= 3) {
          job.partial = true;
          job.stop_reason = "repeated_pages";
          job.next_page = p + 1;
          break;
        }
      } else {
        repeated = 0;
      }
      let added = 0;
      for (const item of data.items) {
        if (!item.sku || seen.has(item.sku)) continue;
        seen.add(item.sku);
        added += 1;
        if (matchesSmartFilters(item, job.filters)) matched.set(item.sku, item);
      }
      job.unique = seen.size;
      job.matched = matched.size;
      job.pages.push({ page: p, added, parsed_count: data.parsed_count, tier: data.tier });
      if (job.pages.length > 5) job.pages.shift();
      job.tier_used = data.tier;
      job.progress_percent = Math.round((job.pages_read / job.total_pages) * 100);
      job.updated_at = new Date().toISOString();
      job.warnings.push(...data.warnings.map((w) => `page ${p}: ${w}`));
    }
    if (job.cancelled) {
      job.status = "cancelled";
      job.partial = true;
      job.stop_reason = "cancelled";
    } else if (job.partial) {
      job.status = "partial";
    } else {
      job.status = "success";
      job.stop_reason = null;
      job.next_page = null;
      job.progress_percent = 100;
    }
    job.items = sortSearchItems([...matched.values()], job.sort);
    job.matched = job.items.length;
    job.done = true;
    job.completed_at = Date.now();
    job.updated_at = new Date().toISOString();
    pruneSearchJobs();
  } catch (error) {
    job.status = "partial";
    job.partial = true;
    job.stop_reason = "job_error";
    job.last_error = { type: "job_error", message: String(error?.message || error).slice(0, 200) };
    job.items = sortSearchItems([...matched.values()], job.sort);
    job.matched = job.items.length;
    job.done = true;
    job.completed_at = Date.now();
    job.updated_at = new Date().toISOString();
  }
}

function makeJobResult(job, includeItems = true) {
  const items = includeItems ? job.items.slice(0, job.limit) : undefined;
  return {
    ...publicJobSummary(job),
    count: includeItems ? items.length : undefined,
    matched: job.matched,
    has_more_matches: includeItems ? job.matched > items.length : undefined,
    truncated: includeItems ? job.matched > items.length : undefined,
    items,
    filters: job.filters,
    sort: job.sort,
    tier_used: job.tier_used,
  };
}

async function toolSmartSearch(args) {
  const opts = validateSmartSearchArgs(args);
  const warnings = [];
  if (opts.filters.deliveryOn || opts.filters.deliveryMethod) {
    warnings.push("delivery_filter_unverified: фильтр доставки по карточке пока не проверяется; результаты не отфильтрованы по доставке");
  }
  const job = {
    id: `job_${Date.now().toString(36)}_${++searchJobSeq}`,
    status: "running",
    query: opts.query,
    mode: opts.mode,
    page: opts.page,
    total_pages: opts.totalPages,
    pages_read: 0,
    tiles_read: 0,
    scanned: 0,
    unique: 0,
    matched: 0,
    progress_percent: 0,
    partial: false,
    stop_reason: null,
    next_page: null,
    pages: [],
    warnings: [...warnings],
    filters: opts.filters,
    sort: opts.sort,
    limit: opts.limit,
    items: [],
    tier_used: "webkit",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    completed_at: null,
    done: false,
    cancelled: false,
  };
  const background = opts.mode === "standard" || opts.mode === "deep";
  searchJobs.set(job.id, job);
  if (background) {
    setTimeout(() => { runSearchJob(job); }, 0);
    return {
      status: "running",
      job_id: job.id,
      query: job.query,
      mode: job.mode,
      page: job.page,
      total_pages: job.total_pages,
      pages_read: 0,
      progress_percent: 0,
      warnings: job.warnings,
      filters: job.filters,
      sort: job.sort,
    };
  }
  await runSearchJob(job);
  if (job.mode === "auto" && opts.maxPagesArg === null && job.matched >= opts.limit) {
    job.stop_reason = "enough_matches";
  }
  return makeJobResult(job, true);
}

async function toolSearchStatus(args) {
  const job = getSearchJob(args.job_id);
  return { ...publicJobSummary(job), filters: job.filters, sort: job.sort, tier_used: job.tier_used };
}

async function toolSearchResults(args) {
  const job = getSearchJob(args.job_id);
  return makeJobResult(job, true);
}

async function toolSearchCancel(args) {
  const job = getSearchJob(args.job_id);
  if (!job.done) {
    job.cancelled = true;
    job.partial = true;
    job.stop_reason = "cancelled";
    job.status = "cancelled";
    job.updated_at = new Date().toISOString();
  }
  return { ...publicJobSummary(job), filters: job.filters, sort: job.sort };
}

// ============================================================================
// Cart mutations (DOM actions from account_dom.js) and order status
// ============================================================================

async function evalAccountDom(argumentsObject) {
  const evaluated = await bridge("/eval", "POST", {
    script: ACCOUNT_DOM,
    arguments: argumentsObject,
  });
  return accountOutcome(evaluated.result);
}

async function navigateToPath(path) {
  await paceOzonRequest();
  const nav = await bridge("/navigate", "POST", { path });
  if (!nav.ok) {
    if (nav.blocked) {
      return { ok: false, result: accountOutcome({ status: nav.human ? "needs_human" : "needs_login", title: nav.title, url: nav.url }) };
    }
    if (nav.offline) throw new OzonError("ozon_offline", nav.message || "Нет доступа к ozon.ru. Проверьте интернет/VPN.");
    if (nav.timeout) throw new OzonError("ozon_timeout", nav.message || "Ozon не ответил вовремя (timeout). Повторите запрос.");
    throw new OzonError("navigation_failed", nav.message || nav.error || "Не удалось открыть страницу Ozon");
  }
  return { ok: true };
}

async function readCartState() {
  const nav = await navigateToPath("/cart/");
  if (!nav.ok) return nav.result;
  const result = await evalAccountDom({ action: "cart", skip: 0, limit: 1000 });
  return result;
}

function findCartItem(cart, sku, title = "") {
  const items = Array.isArray(cart?.items) ? cart.items : [];
  const direct = items.find((it) => String(it.sku || "") === String(sku) || String(it.line_ref || "") === String(sku));
  if (direct) return direct;
  const wanted = String(title || "").replace(/\s+/gu, " ").trim().toLowerCase();
  if (wanted.length >= 8) {
    return items.find((it) => {
      const t = String(it.title || "").replace(/\s+/gu, " ").trim().toLowerCase();
      return t.length >= 8 && (t === wanted || t.startsWith(wanted.slice(0, 40)) || wanted.startsWith(t.slice(0, 40)));
    }) || null;
  }
  return null;
}

async function readProductTitle(sku) {
  const nav = await navigateToPath(`/product/${sku}/`);
  if (!nav.ok) return "";
  const evaluated = await bridge("/eval", "POST", {
    script: "async (args) => ({ title: ((document.querySelector('h1') || {}).innerText || document.title || '').replace(/\\s+/g, ' ').trim() })",
    arguments: {},
  });
  return String(evaluated.result?.title || "").slice(0, 200);
}

async function toolCartAdd(args) {
  const rawSku = requireString(args.sku, "sku", 80);
  const sku = /^cart-[a-f0-9]{24}$/u.test(rawSku) ? rawSku : (/^\d{1,17}$/u.test(rawSku) ? rawSku : null);
  if (!sku) throw new OzonError("bad_request", "sku must be a numeric Ozon SKU or cart line_ref");
  const quantity = optionalInt(args.quantity, "quantity", 1, 100, 1);
  const deliveryAddress = typeof args.delivery_address === "string" ? args.delivery_address.trim() : "";
  if (deliveryAddress.length > 180) throw new OzonError("bad_request", "delivery_address is too long");
  if (!/^\d+$/u.test(sku)) throw new OzonError("bad_request", "ozon_cart_add requires a numeric product SKU");
  const before = await readCartState();
  if (before && before.status === "needs_login") return before;
  const productTitle = await readProductTitle(sku);
  if (!productTitle) {
    const check = await navigateToPath(`/product/${sku}/`);
    if (!check.ok) return check.result;
  }
  let action = await evalAccountDom({ action: "add", sku });
  if (action?.status === "delivery_address_required") {
    if (!deliveryAddress) return { ...action, status: "delivery_address_required", sku, retryable: false };
    const chosen = await evalAccountDom({ action: "choose_cart_address", sku, delivery_address: deliveryAddress });
    if (chosen?.status !== "address_dispatched") return { ...chosen, status: "delivery_address_required", sku, retryable: false };
    await sleep(900);
    action = await evalAccountDom({ action: "added_state", sku });
    if (action?.status === "pending" || action?.status === "already_present") {
      action = await evalAccountDom({ action: "add", sku, delivery_address: deliveryAddress });
    }
  }
  if (action?.status === "unavailable") {
    return { status: "unavailable", sku, retryable: false, message: "Не удалось нажать «В корзину» (кнопка не найдена или требует ручного выбора)." };
  }
  if (action?.status === "clicked" || action?.status === "already_present" || action?.status === "pending" || action?.status === "prepared") {
    await sleep(1400);
  }
  // Verify the result in the cart and set the exact requested quantity if needed.
  let cart = null;
  let item = null;
  const beforeKeys = new Set((before?.items || []).map((it) => it.line_ref || it.sku).filter(Boolean));
  for (let attempt = 0; attempt < 4; attempt++) {
    cart = await readCartState();
    if (cart?.status === "needs_login") return cart;
    item = findCartItem(cart, sku, productTitle);
    if (!item) {
      const fresh = (cart?.items || []).filter((it) => (it.line_ref || it.sku) && !beforeKeys.has(it.line_ref || it.sku));
      if (fresh.length === 1) item = fresh[0];
    }
    if (item) break;
    await sleep(800);
  }
  if (!item) {
    return {
      status: "unverified",
      action: "add",
      sku,
      requested_quantity: quantity,
      retryable: false,
      message: "Действие отправлено, но товар не найден в проверенной корзине; проверьте корзину вручную.",
    };
  }
  let actual = Number(item.quantity);
  if (Number.isInteger(actual) && actual !== quantity) {
    const lineKey = item.sku || item.line_ref || sku;
    for (let attempt = 0; attempt < 4 && actual !== quantity; attempt++) {
      const navCart = await navigateToPath("/cart/");
      if (!navCart.ok) break;
      const setResult = await evalAccountDom({
        action: "set_quantity", sku: lineKey, quantity, expected_quantity: actual,
      });
      if (setResult?.status === "quantity_limit") {
        return { status: "quantity_limit", action: "add", sku, quantity: actual, requested_quantity: quantity, max_quantity: setResult.max_quantity, min_quantity: setResult.min_quantity, retryable: false };
      }
      if (setResult?.status === "unavailable") break;
      await sleep(1300);
      cart = await readCartState();
      item = findCartItem(cart, sku, productTitle);
      if (!item) break;
      actual = Number(item.quantity);
      if (setResult?.status === "at_target" && actual === quantity) break;
    }
  }
  const ok = item && Number(item.quantity) === quantity;
  return {
    status: ok ? "success" : "unverified",
    action: "add",
    sku,
    quantity: Number(item?.quantity),
    requested_quantity: quantity,
    line_ref: item?.line_ref || null,
    delivery_address: deliveryAddress || null,
    verified: ok,
    retryable: false,
    cart_count: cart?.collected_count ?? null,
    cart_partial: cart?.partial ?? null,
  };
}

async function toolCartRemove(args) {
  const rawSku = requireString(args.sku, "sku", 80);
  const sku = /^cart-[a-f0-9]{24}$/u.test(rawSku) ? rawSku : (/^\d{1,17}$/u.test(rawSku) ? rawSku : null);
  if (!sku) throw new OzonError("bad_request", "sku must be a numeric Ozon SKU or cart line_ref");
  const before = await readCartState();
  if (before?.status === "needs_login") return before;
  let existing = findCartItem(before, sku);
  if (!existing && /^\d+$/u.test(sku)) {
    const productTitle = await readProductTitle(sku);
    if (productTitle) {
      const refreshed = await readCartState();
      if (refreshed?.status === "needs_login") return refreshed;
      existing = findCartItem(refreshed, sku, productTitle);
    }
  }
  if (!existing) {
    return { status: "not_found", action: "remove", sku, retryable: false, message: "Товар не найден в корзине." };
  }
  const removeKey = existing.line_ref && existing.line_ref.startsWith("cart-") ? existing.line_ref : (existing.sku || sku);
  let action = await evalAccountDom({ action: "remove", sku: removeKey });
  if (action?.status === "clicked") {
    await sleep(600);
    const confirm = await evalAccountDom({ action: "confirm_remove", sku });
    if (confirm?.status === "clicked") await sleep(1000);
  } else if (action?.status === "unavailable") {
    return { status: "unavailable", action: "remove", sku, retryable: false, message: "Не удалось найти кнопку удаления товара." };
  }
  let cart = null;
  let gone = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    await sleep(attempt === 0 ? 900 : 800);
    cart = await readCartState();
    if (cart?.status === "needs_login") return cart;
    if (!findCartItem(cart, sku) && !(cart?.items || []).some((it) => it.line_ref && it.line_ref === existing.line_ref)) {
      gone = true;
      break;
    }
  }
  return {
    status: gone ? "success" : "unverified",
    action: "remove",
    sku,
    removed: gone,
    verified: gone,
    retryable: false,
    cart_count: cart?.collected_count ?? null,
    cart_partial: cart?.partial ?? null,
  };
}

async function toolOrderStatus(args) {
  const orderNumber = requireString(args.order_number, "order_number", 80).trim();
  if (!/^[A-Za-z0-9_-]{3,64}$/u.test(orderNumber)) throw new OzonError("bad_request", "order_number has invalid format");
  const includeDetails = args.include_details !== false;
  const nav = await navigateToPath(`/my/orderdetails/?orderNumber=${encodeURIComponent(orderNumber)}`);
  if (!nav.ok) return nav.result;
  const evaluated = await bridge("/eval", "POST", { script: ORDERS_DETAILS_DOM, arguments: {} });
  const result = evaluated.result;
  if (!result || result.status !== "ok") return accountOutcome({ status: result?.status || "unavailable" });
  return {
    status: "success",
    tier_used: "webkit",
    requested_order_number: orderNumber,
    ...result,
    ...(includeDetails ? {} : { items: undefined, totals_text: undefined }),
  };
}


// ============================================================================
// Checkout / payment tools (confirmation-gated; never enters bank PIN)
// ============================================================================

const checkoutReviews = new Map();
const confirmationTokens = new Map();
const checkoutFlows = new Map();
let reviewSeq = 0;
let flowSeq = 0;

const CLICK_BY_TEXT_SCRIPT = `async (args) => {
  const clean = (v) => String(v ?? '').replace(/\\s+/g, ' ').trim();
  const visible = (e) => !!e?.getClientRects().length;
  const label = clean(args.label);
  const els = [
    ...document.querySelectorAll('button,[role="button"],a,label,[role="radio"],[role="option"]'),
    ...[...document.querySelectorAll('span,div,p')].filter((e) => e.children.length === 0)
  ].filter(visible);
  let el = els.find((e) => clean(e.innerText) === label) || els.find((e) => clean(e.getAttribute('aria-label')) === label);
  if (!el && args.partial) el = els.find((e) => clean(e.innerText).includes(label));
  if (!el) return {clicked: false};
  el.scrollIntoView({block: 'center', inline: 'nearest'});
  el.click();
  return {clicked: true, tag: el.tagName, text: clean(el.innerText).slice(0, 80)};
}`;

function pruneCheckoutStores() {
  const now = Date.now();
  for (const [id, review] of checkoutReviews) {
    if (now - review.createdAt > 30 * 60_000) checkoutReviews.delete(id);
  }
  for (const [token, entry] of confirmationTokens) {
    if (now > entry.expiresAt || entry.used) confirmationTokens.delete(token);
  }
  for (const [id, flow] of checkoutFlows) {
    if (now - flow.createdAt > 30 * 60_000) checkoutFlows.delete(id);
  }
  while (checkoutReviews.size > 20) checkoutReviews.delete(checkoutReviews.keys().next().value);
  while (checkoutFlows.size > 20) checkoutFlows.delete(checkoutFlows.keys().next().value);
}

async function readCheckoutSnapshot() {
  const evaluated = await bridge("/eval", "POST", { script: CHECKOUT_DOM, arguments: {} });
  return evaluated.result || { status: "unavailable" };
}

async function clickByText(label, partial = false) {
  const evaluated = await bridge("/eval", "POST", { script: CLICK_BY_TEXT_SCRIPT, arguments: { label, partial } });
  return Boolean(evaluated.result?.clicked);
}

async function openCheckout() {
  const nav = await navigateToPath("/cart/");
  if (!nav.ok) return nav.result;
  await paceOzonRequest();
  const clicked = await clickByText("Перейти к оформлению");
  if (!clicked) return { status: "unavailable", message: "Кнопка «Перейти к оформлению» не найдена" };
  await sleep(3500);
  return await readCheckoutSnapshot();
}

function storeReview(snapshot) {
  pruneCheckoutStores();
  const id = `rev_${Date.now().toString(36)}_${++reviewSeq}`;
  const review = { id, snapshot, createdAt: Date.now() };
  checkoutReviews.set(id, review);
  return review;
}

function getReview(reviewId) {
  pruneCheckoutStores();
  const id = requireString(reviewId, "review_id", 120);
  const review = checkoutReviews.get(id);
  if (!review) throw new OzonError("review_required", "review_id не найден или устарел; вызовите ozon_checkout заново");
  return review;
}

function issueToken(reviewId, action, extra = {}) {
  pruneCheckoutStores();
  const token = `conf_${randomUUID().replace(/-/g, "")}`;
  confirmationTokens.set(token, {
    action, reviewId, ...extra, expiresAt: Date.now() + 10 * 60_000, used: false,
  });
  return token;
}

function useToken(tokenRaw, expectedAction) {
  pruneCheckoutStores();
  const token = requireString(tokenRaw, "confirmation_token", 200);
  const entry = confirmationTokens.get(token);
  if (!entry || entry.used || entry.action !== expectedAction || Date.now() > entry.expiresAt) {
    throw new OzonError("review_required", "confirmation_token недействителен или устарел; получите новый review");
  }
  return { token, entry };
}

function checkoutPublic(snapshot, review, extra = {}) {
  const ready = Boolean(snapshot.has_pay_button && !snapshot.shortfall_value);
  return {
    status: "success",
    review_id: review.id,
    ...snapshot,
    options: snapshot.options || snapshot.methods || [],
    payment_ready: ready,
    requires_topup: Boolean(snapshot.shortfall_value),
    ...(ready ? { order_confirmation_token: issueToken(review.id, "order") } : {}),
    ...extra,
  };
}

async function toolCheckout(args) {
  const snapshot = await openCheckout();
  if (snapshot?.status === "needs_login" || snapshot?.status === "needs_human") return accountOutcome(snapshot);
  if (snapshot?.status !== "ok") return accountOutcome({ status: snapshot?.status || "unavailable", ...snapshot });
  const review = storeReview(snapshot);
  return checkoutPublic(snapshot, review);
}

const FILL_CHECKOUT_INPUT_SCRIPT = `async (args) => {
  const clean = (v) => String(v ?? '').replace(/\\s+/g, ' ').trim();
  const visible = (e) => !!e?.getClientRects().length;
  const roots = [...document.querySelectorAll('[role="dialog"],dialog[open],[aria-modal="true"],[data-widget*="modal" i],.vue-portal-target')].filter(visible);
  const inputs = roots.flatMap((r) => [...r.querySelectorAll('input[type="text"],input[type="search"],input:not([type])')]).filter(visible);
  const input = inputs[0];
  if (!input) return {filled: false};
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, args.text);
  input.dispatchEvent(new Event('input', {bubbles: true}));
  input.dispatchEvent(new Event('change', {bubbles: true}));
  return {filled: true, placeholder: clean(input.getAttribute('placeholder')).slice(0, 80)};
}`;

async function toolCheckoutChoose(args) {
  const review = getReview(args.review_id);
  const optionId = requireString(args.option_id, "option_id", 80);
  const options = review.snapshot.options || review.snapshot.methods || [];
  const method = options.find((m) => m.id === optionId || m.label === optionId);
  if (args.search_text !== undefined && args.search_text !== null && String(args.search_text).trim()) {
    const filled = await bridge("/eval", "POST", { script: FILL_CHECKOUT_INPUT_SCRIPT, arguments: { text: String(args.search_text).trim() } });
    if (filled.result?.filled) {
      await sleep(1600);
      const snapshot = await readCheckoutSnapshot();
      if (snapshot.status !== "ok") return accountOutcome({ status: snapshot.status || "unavailable", ...snapshot });
      const next = storeReview(snapshot);
      return checkoutPublic(snapshot, next, { search_text: String(args.search_text).trim(), selected_option: null });
    }
  }
  if (!method) return { status: "invalid_option", review_id: review.id, options };
  await paceOzonRequest();
  const clicked = await clickByText(method.label, true);
  if (!clicked) return { status: "invalid_option", message: "Не удалось выбрать вариант", options };
  await sleep(1700);
  const snapshot = await readCheckoutSnapshot();
  if (snapshot.status === "awaiting_ozon_card" || snapshot.status === "order_placed") return snapshot;
  if (snapshot.status !== "ok") return accountOutcome({ status: snapshot.status || "unavailable", ...snapshot });
  const next = storeReview(snapshot);
  return checkoutPublic(snapshot, next, { selected_option: method });
}

async function toolTopup(args) {
  let review;
  if (args.review_id !== undefined && args.review_id !== null && args.review_id !== "") {
    review = getReview(args.review_id);
  } else {
    const snapshot = await openCheckout();
    if (snapshot?.status === "needs_login" || snapshot?.status === "needs_human") return accountOutcome(snapshot);
    if (snapshot?.status !== "ok") return accountOutcome({ status: snapshot?.status || "unavailable", ...snapshot });
    review = storeReview(snapshot);
  }
  const snapshot = review.snapshot;
  if (!snapshot.shortfall_value && snapshot.has_pay_button) {
    return {
      status: "topup_not_required",
      funding_status: "not_required",
      review_id: review.id,
      total: snapshot.total,
      order_confirmation_token: issueToken(review.id, "order"),
    };
  }
  const suggested = snapshot.shortfall_value ? Number(snapshot.shortfall_value).toFixed(2) : null;
  const bank = typeof args.bank === "string" ? args.bank.trim() : "";
  const amountRaw = args.amount === undefined || args.amount === null ? "" : String(args.amount).trim();
  if (!bank || !amountRaw) {
    return {
      status: "bank_choice_required",
      funding_status: "bank_choice_required",
      review_id: review.id,
      suggested_amount: suggested,
      amount_basis: suggested ? "ozon_topup" : "order_total_estimate",
      banks: snapshot.methods || [],
      shortfall: snapshot.shortfall,
    };
  }
  if (!/^\d+(?:\.\d{1,2})?$/u.test(amountRaw) || Number(amountRaw) <= 0) {
    throw new OzonError("invalid_input", "amount must be a positive number with up to 2 decimals");
  }
  const methods = snapshot.methods || [];
  const match = methods.find((m) => m.label.toLowerCase().includes(bank.toLowerCase()));
  if (!match) {
    return { status: "bank_not_available", funding_status: "bank_not_available", banks: methods, banks_complete: true };
  }
  const token = issueToken(review.id, "topup", { bank: match.label, amount: amountRaw });
  return {
    status: "review",
    funding_status: "funding_request_review",
    review_id: review.id,
    bank: match.label,
    amount: amountRaw,
    suggested_amount: suggested,
    amount_basis: suggested ? "ozon_topup" : "order_total_estimate",
    confirmation_token: token,
  };
}

async function toolTopupConfirm(args) {
  if (args.confirmed !== true) return { status: "confirmation_required", error: "confirmation_required" };
  const { token, entry } = useToken(args.confirmation_token, "topup");
  const review = getReview(entry.reviewId);
  // Re-read the checkout to detect changed terms before any payment action.
  const current = await readCheckoutSnapshot();
  if (current.status === "awaiting_ozon_card" || current.status === "order_placed") return current;
  const fresh = current.status === "ok" ? current : await openCheckout();
  if (fresh.status !== "ok" || fresh.total !== review.snapshot.total || fresh.shortfall !== review.snapshot.shortfall) {
    return { status: "checkout_changed", funding_status: "checkout_changed", message: "Условия заказа изменились; получите новый review" };
  }
  const label = fresh.has_topup_button ? "Пополнить и оплатить" : (fresh.has_pay_button ? "Оплатить онлайн" : null);
  if (!label) return { status: "review_required", error: "review_required" };
  await paceOzonRequest();
  const clicked = await clickByText(label);
  if (!clicked) return { status: "unverified", message: "Кнопка оплаты не найдена" };
  entry.used = true;
  await sleep(4000);
  const after = await readCheckoutSnapshot();
  if (after.status === "awaiting_ozon_card" || after.status === "order_placed") {
    const flowId = `flow_${Date.now().toString(36)}_${++flowSeq}`;
    checkoutFlows.set(flowId, { id: flowId, createdAt: Date.now(), reviewId: review.id, action: "topup", bank: entry.bank, amount: entry.amount });
    return { ...after, flow_id: flowId, funding_status: after.status === "awaiting_ozon_card" ? "awaiting_ozon_card" : "order_placed", bank: entry.bank, amount: entry.amount };
  }
  return { ...after, status: after.status === "ok" ? "unverified" : after.status, funding_status: after.status === "ok" ? "payment_pending" : after.status };
}

async function toolOrderConfirm(args) {
  if (args.confirmed !== true) return { status: "confirmation_required", error: "confirmation_required" };
  const { token, entry } = useToken(args.confirmation_token, "order");
  const review = getReview(entry.reviewId);
  const current = await readCheckoutSnapshot();
  if (current.status === "awaiting_ozon_card" || current.status === "order_placed") return current;
  const fresh = current.status === "ok" ? current : await openCheckout();
  if (fresh.status !== "ok" || fresh.total !== review.snapshot.total) {
    return { status: "order_terms_changed", message: "Условия заказа изменились; получите новый review" };
  }
  if (fresh.shortfall_value || !fresh.has_pay_button) {
    return { status: "topup_required", funding_status: "bank_choice_required", suggested_amount: fresh.shortfall_value ? Number(fresh.shortfall_value).toFixed(2) : null, review_id: review.id };
  }
  await paceOzonRequest();
  const clicked = await clickByText("Оплатить онлайн");
  if (!clicked) return { status: "unverified", message: "Кнопка «Оплатить онлайн» не найдена" };
  entry.used = true;
  await sleep(4000);
  const after = await readCheckoutSnapshot();
  if (after.status === "awaiting_ozon_card" || after.status === "order_placed") {
    const flowId = `flow_${Date.now().toString(36)}_${++flowSeq}`;
    checkoutFlows.set(flowId, { id: flowId, createdAt: Date.now(), reviewId: review.id, action: "order" });
    return { ...after, flow_id: flowId, ...(after.status === "order_placed" ? { order_placed: true } : {}) };
  }
  return { ...after, status: after.status === "ok" ? "payment_pending" : after.status };
}

async function toolCheckoutContinue(args) {
  const flowId = requireString(args.flow_id, "flow_id", 120);
  pruneCheckoutStores();
  const flow = checkoutFlows.get(flowId);
  if (!flow) return { status: "review_required", error: "flow_not_found" };
  const snapshot = await readCheckoutSnapshot();
  if (snapshot.status === "awaiting_ozon_card") return { ...snapshot, flow_id: flowId, funding_status: "awaiting_ozon_card" };
  if (snapshot.status === "order_placed") return { ...snapshot, flow_id: flowId, order_placed: true };
  if (snapshot.status === "ok") {
    const review = storeReview(snapshot);
    return checkoutPublic(snapshot, review, { flow_id: flowId, status: "ready" });
  }
  return { ...snapshot, flow_id: flowId };
}

async function toolSessionStatus() {
  const status = await bridge("/status");
  return {
    status: "success",
    ozon_logged_in: Boolean(status.logged_in),
    cookie_names: status.cookie_names || [],
    cookie_count: status.cookie_count || 0,
    webview_state: status.state || "unknown",
    direct_state: directStateLabel(),
    direct_last_status: directState.lastStatus,
    direct_last_reason: directState.lastReason,
    antibot: {
      solver: "local-js-challenge-v1",
      profile: "Edge151-Windows-baseline",
      last_solve: directState.lastSolve,
      stats: { ...directState.stats },
    },
    title: status.title || "",
    url: status.url || "",
    hint: status.logged_in
      ? "Ozon-сессия найдена; цены и корзина используют ваш аккаунт."
      : "Вход не выполнен. Откройте Settings → «Веб-сессия плагина» → «Открыть Ozon»; публичный поиск/карточки/отзывы могут работать и без входа.",
  };
}

const TOOLS = [
  {
    name: "ozon_search",
    description: "Поиск товаров на Ozon (российский маркетплейс). Возвращает sku, название, цену в рублях, рейтинг, отзывы, остаток, фото и ссылку. Использует сессию Ozon в приложении.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Поисковый запрос на русском." },
        page: { type: "integer", minimum: 1, maximum: 10, description: "Страница результатов (1..10)." },
        limit: { type: "integer", minimum: 1, maximum: 30, description: "Максимум товаров (по умолчанию 30)." },
      },
      required: ["query"],
    },
  },
  {
    name: "ozon_search_pages",
    description: "Пакетное чтение нескольких последовательных страниц поиска Ozon: уникальные SKU, сводка по каждой странице, partial/reason/next_page при обрыве.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Поисковый запрос." },
        page: { type: "integer", minimum: 1, maximum: 10, description: "Начальная страница (по умолчанию 1)." },
        pages: { type: "integer", minimum: 1, maximum: 10, description: "Сколько страниц прочитать (по умолчанию 3)." },
        limit: { type: "integer", minimum: 1, maximum: 30, description: "Максимум товаров на страницу (по умолчанию 30)." },
      },
      required: ["query"],
    },
  },
  {
    name: "ozon_smart_search",
    description: "Умный подбор Ozon с фильтрами по цене, рейтингу, числу отзывов, объёму (мл), обязательным/исключающим словам, сортировке и режимам auto/fast/standard/deep. standard/deep запускают фоновое задание.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        page: { type: "integer", minimum: 1, maximum: 100 },
        pages: { type: "integer", minimum: 1, maximum: 100 },
        max_pages: { type: "integer", minimum: 1, maximum: 100 },
        mode: { type: "string", enum: ["auto", "fast", "standard", "deep"] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        sort: { type: "string", enum: ["popular", "price_asc", "price_desc", "rating", "reviews"] },
        min_price: { type: "number" },
        max_price: { type: "number" },
        min_rating: { type: "number", minimum: 0, maximum: 5 },
        min_reviews: { type: "number" },
        min_volume_ml: { type: "number" },
        max_volume_ml: { type: "number" },
        required_terms: { type: "array", items: { type: "string" } },
        exclude_terms: { type: "array", items: { type: "string" } },
        delivery_on: { type: "string" },
        delivery_method: { type: "string", enum: ["courier", "pickup"] },
      },
      required: ["query"],
    },
  },
  {
    name: "ozon_search_status",
    description: "Статус фонового задания ozon_smart_search (standard/deep): прогресс, страницы, partial, stop_reason, next_page.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
    },
  },
  {
    name: "ozon_search_results",
    description: "Результаты фонового задания ozon_smart_search по job_id (можно вызывать во время выполнения для промежуточных результатов).",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
    },
  },
  {
    name: "ozon_search_cancel",
    description: "Отменить фоновое задание ozon_smart_search; уже найденные товары сохраняются.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
    },
  },
  {
    name: "ozon_card",
    description: "Карточка товара Ozon: цена/цена с Ozon Картой, старая цена, наличие, рейтинг, число отзывов, продавец, характеристики, фото.",
    inputSchema: {
      type: "object",
      properties: {
        sku_or_path: { type: "string", description: "SKU, путь /product/<digits>/ или ссылка ozon.ru." },
      },
      required: ["sku_or_path"],
    },
  },
  {
    name: "ozon_reviews",
    description: "Отзывы и рейтинг товара Ozon с пагинацией. Отзывы общие для вариантов карточки; item_id показывает реальный SKU отзыва.",
    inputSchema: {
      type: "object",
      properties: {
        sku_or_path: { type: "string", description: "SKU, путь /product/<digits>/ или ссылка ozon.ru." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Максимум отзывов." },
        sort: { type: "string", enum: ["recent", "best", "worst"], description: "recent | best | worst." },
      },
      required: ["sku_or_path"],
    },
  },
  {
    name: "ozon_cart",
    description: "Корзина Ozon в аккаунте пользователя: товары, количество, цены, наличие. Требует входа в Ozon в приложении. Только чтение.",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, maximum: 10, description: "Страница корзины." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Товаров на страницу." },
      },
    },
  },
  {
    name: "ozon_favorites",
    description: "Избранное Ozon в аккаунте пользователя: товары с ценами и ссылками. Требует входа в Ozon в приложении. Только чтение.",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, maximum: 10, description: "Страница избранного." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Товаров на страницу." },
      },
    },
  },
  {
    name: "ozon_cart_add",
    description: "Добавить товар в корзину Ozon (или изменить количество уже добавленного) и проверить результат в корзине. Меняет состояние корзины; требует входа. При необходимости адреса вернёт delivery_address_required.",
    inputSchema: {
      type: "object",
      properties: {
        sku: { type: "string", description: "Числовой SKU товара." },
        quantity: { type: "integer", minimum: 1, maximum: 100, description: "Итоговое количество (по умолчанию 1)." },
        delivery_address: { type: "string", description: "Сохранённый адрес доставки, если Ozon его требует." },
      },
      required: ["sku"],
    },
  },
  {
    name: "ozon_cart_remove",
    description: "Удалить товар из корзины Ozon (по SKU или line_ref) с подтверждением диалога и проверкой результата. Меняет состояние корзины; требует входа.",
    inputSchema: {
      type: "object",
      properties: {
        sku: { type: "string", description: "Числовой SKU товара или cart line_ref." },
      },
      required: ["sku"],
    },
  },
  {
    name: "ozon_orders",
    description: "Полная история покупок/заказов Ozon (вкладка «Завершённые»): проходит ВСЕ доступные фильтры по годам (2019…2026 и т.д.), а не только первые 10–35 заказов. Возвращает карточки заказов: номер, статус, дату, доставку, цены/сумму, год; для первого заказа на странице (offset=0) — также состав, итоги и оплату. Пагинация: limit 1..100 (по умолчанию 20), offset/next_offset или page; при has_more=true запросите next_offset. Поиск по всей истории: query (номер, дата/месяц, год, статус, доставка, сумма, фрагмент текста); query/product_query проходит все годы. year — ограничить одним годом. count_only — только количество. Результат кэшируется в памяти 120 с (refresh=true — пересканировать). Названия товаров не отображаются в карточках списка: для состава конкретного номера используйте ozon_order_status. Только чтение. Требует входа.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Сколько заказов вернуть за вызов (по умолчанию 20, максимум 100)." },
        offset: { type: "integer", minimum: 0, maximum: 10000, description: "Смещение по полной истории (next_offset из предыдущего ответа)." },
        page: { type: "integer", minimum: 1, maximum: 100, description: "Альтернатива offset: номер страницы (1 = первые limit заказов)." },
        year: { type: "integer", minimum: 2010, maximum: 2100, description: "Только заказы выбранного года (фильтр Ozon). Без year сканируется вся история." },
        query: { type: "string", description: "Поиск по всей истории: номер заказа, дата/месяц/год, статус, доставка, сумма или фрагмент текста карточки." },
        product_query: { type: "string", description: "Алиас query (для совместимости)." },
        count_only: { type: "boolean", description: "Вернуть только количество/охват без списка заказов." },
        include_items: { type: "boolean", description: "Загрузить состав и итоги первого заказа на странице (offset=0; по умолчанию true)." },
        include_details: { type: "boolean", description: "Алиас include_items." },
        refresh: { type: "boolean", description: "Принудительно пересканировать историю заказов, игнорируя кэш." },
      },
    },
  },
  {
    name: "ozon_order_status",
    description: "Статус и детали конкретного заказа Ozon по номеру: дата, статус, товары, итоги и оплата. Только чтение. Требует входа.",
    inputSchema: {
      type: "object",
      properties: {
        order_number: { type: "string", description: "Номер заказа Ozon." },
        include_details: { type: "boolean", description: "Включать состав и итоги (по умолчанию true)." },
      },
      required: ["order_number"],
    },
  },
  {
    name: "ozon_checkout",
    description: "Открыть оформление заказа Ozon и вернуть снимок: состав/итог, способы оплаты, кнопка оплаты, необходимость пополнения, review_id. Ничего не оплачивает.",
    inputSchema: { type: "object", properties: { refresh: { type: "boolean" } } },
  },
  {
    name: "ozon_checkout_choose",
    description: "Выбрать вариант на оформлении (например способ оплаты) по option_id из ozon_checkout и вернуть новый review_id.",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "string" },
        option_id: { type: "string" },
        search_text: { type: "string" },
      },
      required: ["review_id", "option_id"],
    },
  },
  {
    name: "ozon_checkout_continue",
    description: "Продолжить оформление после подтверждения/ожидания оплаты по flow_id: вернёт awaiting_ozon_card, order_placed или новый review.",
    inputSchema: { type: "object", properties: { flow_id: { type: "string" } }, required: ["flow_id"] },
  },
  {
    name: "ozon_topup",
    description: "Проверить необходимость пополнения Ozon Банка на оформлении. Без bank/amount возвращает bank_choice_required и suggested_amount; с bank/amount — funding_request_review и confirmation_token. Реальных переводов не делает.",
    inputSchema: {
      type: "object",
      properties: {
        bank: { type: "string" },
        review_id: { type: "string" },
        amount: { type: "string" },
      },
    },
  },
  {
    name: "ozon_topup_confirm",
    description: "Подтвердить пополнение/оплату по confirmation_token и логическому confirmed=true; открывает банковское подтверждение, но никогда не вводит код-пароль.",
    inputSchema: {
      type: "object",
      properties: {
        confirmation_token: { type: "string" },
        confirmed: { type: "boolean" },
      },
      required: ["confirmation_token", "confirmed"],
    },
  },
  {
    name: "ozon_order_confirm",
    description: "Подтвердить оплату заказа по confirmation_token и confirmed=true; при нехватке средств вернёт topup_required, иначе откроет банковское подтверждение (PIN вводит пользователь).",
    inputSchema: {
      type: "object",
      properties: {
        confirmation_token: { type: "string" },
        confirmed: { type: "boolean" },
      },
      required: ["confirmation_token", "confirmed"],
    },
  },
  {
    name: "ozon_session_status",
    description: "Проверить, видит ли приложение вход в аккаунт Ozon (без раскрытия значений cookie) и состояние WebKit-страницы.",
    inputSchema: { type: "object", properties: {} },
  },
];

const HANDLERS = {
  ozon_search: toolSearch,
  ozon_search_pages: toolSearchPages,
  ozon_smart_search: toolSmartSearch,
  ozon_search_status: toolSearchStatus,
  ozon_search_results: toolSearchResults,
  ozon_search_cancel: toolSearchCancel,
  ozon_card: toolCard,
  ozon_reviews: toolReviews,
  ozon_cart: toolCart,
  ozon_cart_add: toolCartAdd,
  ozon_cart_remove: toolCartRemove,
  ozon_favorites: toolFavorites,
  ozon_orders: toolOrders,
  ozon_order_status: toolOrderStatus,
  ozon_checkout: toolCheckout,
  ozon_checkout_choose: toolCheckoutChoose,
  ozon_checkout_continue: toolCheckoutContinue,
  ozon_topup: toolTopup,
  ozon_topup_confirm: toolTopupConfirm,
  ozon_order_confirm: toolOrderConfirm,
  ozon_session_status: toolSessionStatus,
};

async function handle(message) {
  if (!message || typeof message !== "object") return;
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === "notifications/initialized") initialized = true;
    return;
  }
  try {
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      initialized = true;
      return reply(id, {
        protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ozon-pocketdeep-mcp", version: "0.5.0" },
      });
    }
    if (method === "ping") return reply(id, {});
    if (method === "tools/list") return reply(id, { tools: TOOLS });
    if (method === "tools/call") {
      if (!initialized) throw new OzonError("not_initialized", "Server not initialized");
      const name = params?.name;
      const handler = HANDLERS[name];
      if (!handler) return replyError(id, -32602, `Unknown tool: ${name}`);
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      try {
        const result = await handler(args);
        return reply(id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: false,
        });
      } catch (error) {
        const code = error instanceof OzonError ? error.code : "ozon_error";
        return reply(id, {
          content: [{ type: "text", text: JSON.stringify({ status: "error", error: code, message: String(error?.message || error) }) }],
          isError: true,
        });
      }
    }
    return replyError(id, -32601, `Method not found: ${method}`);
  } catch (error) {
    return replyError(id, -32603, String(error?.message || error));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  handle(message);
});
rl.on("close", () => process.exit(0));
