/**
 * Crypto primitives used by the Ozon ABT JS-challenge solver.
 * Uses only Node's built-in `node:crypto` (available in NodeMobile), so the
 * plugin has no npm dependencies.
 */
import crypto from "node:crypto";

export function md5Hex(input) {
  return crypto.createHash("md5").update(String(input), "utf8").digest("hex");
}

/**
 * Lenient base64 decode matching browser `atob()` / Buffer.from(..., "base64"):
 * stop at first '='; if the tail has 1 leftover char drop it.
 */
export function lenientB64Decode(input) {
  let s = String(input).split("=")[0];
  const rem = s.length % 4;
  if (rem === 1) s = s.slice(0, -1);
  else if (rem) s += "=".repeat(4 - rem);
  return Buffer.from(s, "base64");
}

/** challenge = "xxx" + base64("version,id,token") -> [version, id, token] */
export function parseChallenge(challenge) {
  return lenientB64Decode(String(challenge).slice(3)).toString("latin1").split(",");
}

/** Derive the OpenSSL KDF password from a challenge and per-request random key. */
export function deriveKdfKey(challengeData, randomKeyMd5) {
  let key = md5Hex(md5Hex(randomKeyMd5.slice(0, 4)) + challengeData[2]);
  let iterations = 0;
  for (let i = 0; i < challengeData[1].length; i++) iterations += challengeData[1].charCodeAt(i);
  iterations %= 4;
  for (let i = 0; i < iterations; i++) key = md5Hex(key);
  return key;
}

function evpBytesToKey(password, salt, keyLen, ivLen) {
  const derived = [];
  let total = 0;
  let prev = Buffer.alloc(0);
  while (total < keyLen + ivLen) {
    prev = crypto.createHash("md5").update(Buffer.concat([prev, Buffer.from(password, "utf8"), salt])).digest();
    derived.push(prev);
    total += prev.length;
  }
  const all = Buffer.concat(derived);
  return { key: all.subarray(0, keyLen), iv: all.subarray(keyLen, keyLen + ivLen) };
}

/**
 * CryptoJS OpenSSL-compatible AES-256-CBC with random salt:
 * base64("Salted__" + salt + ciphertext), PKCS#7 padding.
 * keyLength / ivLength are in CryptoJS words (4 bytes).
 */
export function kdfEncrypt(text, key, { keyLength = 8, ivLength = 4, salt } = {}) {
  const saltBytes = salt ? Buffer.from(salt) : crypto.randomBytes(8);
  const keyBytesLen = keyLength * 4;
  const ivBytesLen = ivLength * 4;
  const derived = evpBytesToKey(key, saltBytes, keyBytesLen, ivBytesLen);
  const cipher = crypto.createCipheriv(`aes-${keyBytesLen * 8}-cbc`, derived.key, derived.iv);
  const encrypted = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from("Salted__", "ascii"), saltBytes, encrypted]).toString("base64");
}

/** XOR the fp JSON string with the challenge token, cycling over its code units. */
export function xorWithToken(text, token) {
  const tokenCodes = [];
  for (let i = 0; i < token.length; i++) tokenCodes.push(token.charCodeAt(i));
  if (!tokenCodes.length) throw new Error("empty challenge token");
  const out = new Array(text.length);
  for (let i = 0; i < text.length; i++) {
    out[i] = String.fromCharCode(tokenCodes[i % tokenCodes.length] ^ text.charCodeAt(i));
  }
  return out.join("");
}

/** Insert the 4-char marker into the middle of the base64 ciphertext. */
export function insertMarker(cipher, marker) {
  const mid = Math.floor(cipher.length / 2);
  return cipher.slice(0, mid) + marker + cipher.slice(mid);
}
