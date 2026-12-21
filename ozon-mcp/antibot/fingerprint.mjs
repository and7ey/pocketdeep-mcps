/**
 * Assemble and encrypt the 32-key ABT fingerprint (`fp`).
 * The base template (fp_base.json) is a real Edge 151 / Windows capture;
 * dynamic values come from dynamic.mjs, the PoW result and the request URL.
 * Key order is fixed because JSON.stringify output is XORed and encrypted.
 */
import fs from "node:fs";
import { deriveKdfKey, insertMarker, kdfEncrypt, md5Hex, parseChallenge, xorWithToken } from "./crypto.mjs";
import { applyProfile, BASELINE_PROFILE } from "./profile.mjs";
import { buildBrowser2 } from "./pow.mjs";

export const FP_KEY_ORDER = [
  "challenge", "user_agent", "browser", "props", "screen_1", "screen_2", "screen_3",
  "touch", "battery", "location", "context", "storage", "hev", "media_devices",
  "navigator", "performance", "video", "webgl", "canvas", "fn_1", "fn_2", "fn_3",
  "ts", "nonce", "pzs", "pzc", "css", "rtc", "fonts", "browser_2", "timings", "ctm",
];

let FP_BASE = null;
function loadFpBase() {
  if (!FP_BASE) {
    const raw = fs.readFileSync(new URL("./fp_base.json", import.meta.url), "utf8");
    FP_BASE = JSON.parse(raw);
  }
  return JSON.parse(JSON.stringify(FP_BASE));
}

export function buildPerformance(timeline, memory) {
  const t = timeline.timing;
  return {
    "@proto:Performance": {
      "@proto:EventTarget": {},
      "@get:interactionCount": 0,
      "@get:eventCounts": { "@proto:EventCounts": { "@get:size": 36 } },
      "@get:memory": {
        "@proto:Object": {
          "@get:jsHeapSizeLimit": memory.limit,
          "@get:usedJSHeapSize": memory.used,
          "@get:totalJSHeapSize": memory.total,
        },
      },
      "@get:navigation": {
        "@proto:PerformanceNavigation": {
          "@val:TYPE_RESERVED": 255,
          "@val:TYPE_BACK_FORWARD": 2,
          "@val:TYPE_RELOAD": 1,
          "@val:TYPE_NAVIGATE": 0,
          "@get:redirectCount": 0,
          "@get:type": 0,
        },
      },
      "@get:timing": {
        "@proto:PerformanceTiming": {
          "@get:loadEventEnd": t.loadEventEnd,
          "@get:loadEventStart": t.loadEventStart,
          "@get:domComplete": t.domComplete,
          "@get:domContentLoadedEventEnd": t.domContentLoadedEventEnd,
          "@get:domContentLoadedEventStart": t.domContentLoadedEventStart,
          "@get:domInteractive": t.domInteractive,
          "@get:domLoading": t.domLoading,
          "@get:responseEnd": t.responseEnd,
          "@get:responseStart": t.responseStart,
          "@get:requestStart": t.requestStart,
          "@get:secureConnectionStart": t.secureConnectionStart,
          "@get:connectEnd": t.connectEnd,
          "@get:connectStart": t.connectStart,
          "@get:domainLookupEnd": t.domainLookupEnd,
          "@get:domainLookupStart": t.domainLookupStart,
          "@get:fetchStart": t.fetchStart,
          "@get:redirectEnd": t.redirectEnd,
          "@get:redirectStart": t.redirectStart,
          "@get:unloadEventEnd": t.unloadEventEnd,
          "@get:unloadEventStart": t.unloadEventStart,
          "@get:navigationStart": t.navigationStart,
        },
      },
      "@get:onresourcetimingbufferfull": "_n_",
      "@get:timeOrigin": timeline.timeOrigin,
    },
  };
}

const FN1_EXC = "TypeError: Function.prototype.toString requires that 'this' be a Function";

export function buildStack(href, line, cols) {
  const at = (i) => `(${href}:${line}:${cols[i]})`;
  return `${FN1_EXC}\n` +
    "    at Object.toString (<anonymous>)\n" +
    `    at Object.aQ [as fnCall1] ${at(0)}\n` +
    `    at S.g.<computed>.<computed> ${at(1)}\n` +
    `    at S.runFuncAt ${at(2)}\n` +
    `    at ${href}:${line}:${cols[3]}\n` +
    `    at async bE ${at(4)}`;
}

function postTimings(timeline) {
  const t = timeline.timing;
  return {
    connectStart: t.connectStart,
    secureConnectionStart: t.secureConnectionStart,
    unloadEventEnd: t.unloadEventEnd,
    domainLookupStart: t.domainLookupStart,
    domainLookupEnd: t.domainLookupEnd,
    responseStart: t.responseStart,
    connectEnd: t.connectEnd,
    responseEnd: t.responseEnd,
    requestStart: t.requestStart,
    domLoading: t.domLoading,
    redirectStart: t.redirectStart,
    loadEventEnd: t.loadEventEnd,
    domComplete: t.domComplete,
    navigationStart: t.navigationStart,
    loadEventStart: t.loadEventStart,
    domContentLoadedEventEnd: t.domContentLoadedEventEnd,
    unloadEventStart: t.unloadEventStart,
    redirectEnd: t.redirectEnd,
    domInteractive: t.domInteractive,
    fetchStart: t.fetchStart,
    domContentLoadedEventStart: t.domContentLoadedEventStart,
    jobStart: timeline.jobStart,
    jobEnd: timeline.jobEnd,
  };
}

/**
 * @param {object} powResult result of solvePow()
 * @param {string} href final challenge response URL
 * @param {object} dyn result of buildDynamic()
 * @param {object} opts {profile, randomKey, randomKeyString, salt, stackHref, stackLine}
 */
export function buildFp(powResult, href, dyn, opts = {}) {
  const profile = opts.profile || BASELINE_PROFILE;
  const challengeData = parseChallenge(powResult.challenge);
  const randomKeyString = opts.randomKeyString ?? String(opts.randomKey ?? Math.random());
  const randomKeyMd5 = md5Hex(randomKeyString);
  const key = deriveKdfKey(challengeData, randomKeyMd5);

  const origin = String(href).replace(/^(\w+:\/\/[^/?#]+).*$/, "$1");
  const browser2 = buildBrowser2(powResult.template, profile.userAgent, powResult.version);

  const fp = loadFpBase();
  applyProfile(fp, profile);

  fp.challenge = { id: powResult.id, version: powResult.version, checkStr: randomKeyMd5.slice(0, 10) };
  fp.location = { "@val:referrer": href, "@val:ploc": origin, "@val:loc": origin };
  fp.performance = buildPerformance(dyn.timeline, dyn.memory);
  fp.fn_1 = {
    exc: FN1_EXC,
    stack: buildStack(opts.stackHref || href, opts.stackLine ?? powResult.scriptLine, powResult.cols),
  };
  fp.ts = dyn.ts;
  fp.nonce = md5Hex(String(dyn.ts)).slice(-7);
  fp.pzs = powResult.pzs;
  fp.pzc = powResult.pzc;
  fp.browser_2 = browser2;
  fp.timings = dyn.timings;
  fp.ctm = dyn.ctm;

  const conn = fp.navigator["@proto:Navigator"]["@get:connection"]["@proto:NetworkInformation"];
  conn["@get:downlink"] = dyn.connection.downlink;
  conn["@get:rtt"] = dyn.connection.rtt;
  conn["@get:effectiveType"] = dyn.connection.effectiveType;

  const ordered = {};
  for (const k of FP_KEY_ORDER) ordered[k] = fp[k];

  const encrypted = kdfEncrypt(xorWithToken(JSON.stringify(ordered), powResult.token), key, { salt: opts.salt });
  const fpString = insertMarker(encrypted, randomKeyMd5.slice(0, 4));

  return {
    fp: fpString,
    token: powResult.token,
    browser_2: browser2,
    timings: postTimings(dyn.timeline),
  };
}

export function fingerprintKeyOrder() {
  return FP_KEY_ORDER.slice();
}
