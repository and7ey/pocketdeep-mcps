import crypto from "node:crypto";
import { lenientB64Decode, parseChallenge } from "./crypto.mjs";

/** Difficulty (`pz`, leading zero bits) is base64 JSON in token segment 4. */
export function challengeDifficulty(token) {
  const part = String(token).split(":")[3] || "";
  let json = null;
  try {
    json = JSON.parse(lenientB64Decode(part).toString("latin1"));
  } catch {
    json = null;
  }
  const dis = Number(json?.pz);
  if (json?.pz === undefined || json?.pz === null) {
    // Ozon challenge v50_5 (observed Dec 2026) uses a different token layout
    // without `pz`; its fp is built by the CDN VM script and is not supported
    // by this reference-format solver yet.
    throw new Error("unsupported_challenge_format: token has no pz (v50_5?)");
  }
  if (!Number.isFinite(dis) || dis < 0 || dis > 64) throw new Error("invalid challenge difficulty");
  return Math.trunc(dis);
}

export function leadingZeroBitsOk(digest, dis) {
  for (let i = 0; i < dis; i++) {
    if (digest[i >> 3] & (0x80 >> (i & 7))) return false;
  }
  return true;
}

/**
 * PoW: smallest non-negative n such that md5(pzs + n) starts with `dis` zero bits.
 */
export function findNonce(pzs, dis) {
  const prefix = Buffer.from(pzs, "utf8");
  for (let n = 0; n < 0x7fffffff; n++) {
    const digest = crypto.createHash("md5").update(prefix).update(String(n), "ascii").digest();
    if (leadingZeroBitsOk(digest, dis)) return n;
  }
  throw new Error("proof-of-work nonce not found");
}

export function solvePow(page, { now = () => Date.now() } = {}) {
  if (!page.challenge) throw new Error("challenge page has no challenge field");
  if (!page.template) throw new Error("browser_2 template not found in challenge bytecode");
  const challengeData = parseChallenge(page.challenge);
  const token = challengeData[2];
  if (!token) throw new Error("challenge token is missing");
  const dis = challengeDifficulty(token);
  const pzs = token.slice(0, 20);
  const begin = now();
  const pzc = findNonce(pzs, dis);
  const powMs = Math.max(0, now() - begin);
  return {
    challenge: page.challenge,
    version: challengeData[0],
    id: challengeData[1],
    token,
    template: page.template,
    scriptLine: page.scriptLine,
    cols: page.cols,
    pzs,
    pzc,
    powMs,
  };
}

let CRC_TABLE = null;
export function crc32(str) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c >>> 0;
    }
  }
  let c = -1;
  for (let i = 0; i < str.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ str.charCodeAt(i)) & 255];
  return (c ^ -1) >>> 0;
}

/**
 * browser_2 = browser name + " v" + three CRC32(user_agent + version) bytes
 * selected by the indices encoded in the template (e.g. "ChromiumEdge************312").
 */
export function buildBrowser2(template, userAgent, challengeVersion) {
  const parts = String(template).split("*").filter(Boolean);
  const idx = (parts[1] || "012").split("");
  const d = crc32(userAgent + challengeVersion);
  const bytes = [d >>> 24 & 255, d >>> 16 & 255, d >>> 8 & 255, d & 255];
  return `${parts[0]} v${bytes[idx[0]]}.${bytes[idx[1]]}.${bytes[idx[2]]}`;
}
