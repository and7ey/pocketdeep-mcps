/**
 * High-level ABT JS-challenge solver:
 *   challenge HTML -> parse -> PoW -> dynamic values -> encrypted fp
 *   -> payload for POST /abt/result {token, fp, info, error, timings}.
 */
import { isCaptchaChallenge, isJsChallenge, parsePage, parseScript } from "./page.mjs";
import { solvePow } from "./pow.mjs";
import { buildDynamic } from "./dynamic.mjs";
import { buildFp } from "./fingerprint.mjs";
import { BASELINE_PROFILE } from "./profile.mjs";

export { isCaptchaChallenge, isJsChallenge, parsePage };

const SCRIPT_CACHE = new Map();

async function defaultFetchScript(url) {
  const hit = SCRIPT_CACHE.get(url);
  if (hit) return hit;
  const res = await fetch(url, {
    headers: { accept: "*/*", "user-agent": BASELINE_PROFILE.userAgent },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`challenge script HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 2_000_000) throw new Error("challenge script too large");
  if (SCRIPT_CACHE.size > 8) SCRIPT_CACHE.clear();
  SCRIPT_CACHE.set(url, text);
  return text;
}

export async function solveChallenge(html, pageUrl, opts = {}) {
  const rng = opts.rng || Math.random;
  const now = opts.now || (() => Date.now());
  let page = opts.page || parsePage(html, { pageUrl });
  if (!isJsChallenge(html)) throw new Error("not a JS challenge page");

  let stackHref = opts.stackHref || pageUrl;
  let stackLine = page.scriptLine;
  if (!page.template) {
    if (!page.scriptSrc) throw new Error("challenge script not found in page");
    const scriptText = opts.scriptText ?? (await (opts.fetchScript || defaultFetchScript)(page.scriptSrc));
    const parsed = parseScript(scriptText);
    page = { ...page, ...parsed, inline: false };
    stackHref = opts.stackHref || page.scriptSrc;
    stackLine = 1;
  }
  if (!page.template) throw new Error("browser_2 template not found in challenge bytecode");

  const collectStart = opts.collectStart ?? now();
  const pow = solvePow(page, { now });
  if (pow.powMs > 60_000) throw new Error("proof-of-work took too long");
  const dyn = opts.dynamic ?? buildDynamic(pow.powMs, collectStart, rng);
  const built = buildFp(pow, pageUrl, dyn, {
    profile: opts.profile || BASELINE_PROFILE,
    randomKey: opts.randomKey,
    randomKeyString: opts.randomKeyString,
    salt: opts.salt,
    stackHref,
    stackLine,
  });

  return {
    payload: {
      token: built.token,
      fp: built.fp,
      info: '{"cookie_enabled":"true"}',
      error: "",
      timings: built.timings,
    },
    token: built.token,
    fp: built.fp,
    browser_2: built.browser_2,
    timings: built.timings,
    pow_ms: pow.powMs,
    difficulty_nonce: pow.pzc,
    difficulty_bits: undefined,
    external_script: !page.inline,
    stack_href: stackHref,
  };
}
