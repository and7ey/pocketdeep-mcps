/**
 * Parser for the Ozon ABT JS-challenge page.
 *
 * Ozon ships the challenge logic either inline (`<script>(function(){...}`)
 * or as an external CDN script (`/s3/abt-challenge/script_vXX_Y.js`). Both
 * contain a base64-encoded VM bytecode stream; the browser_2 template
 * ("ChromiumEdge************312") is a LOADSTR constant inside that bytecode.
 */
import { lenientB64Decode } from "./crypto.mjs";

// 5 stack-frame code shapes used by fn_1's synthetic call stack. Their hex
// subscripts are randomized on every challenge, so match the code shape only.
export const FRAME_PATTERNS = [
  /try\{return window\[b\[0x[\da-f]+\]\]\[b\[0x[\da-f]+\]\+b\[0x[\da-f]+\]\]\[b\[0x[\da-f]+\]\]\}catch/,
  /e,f,l;g\(e=a\[b\[0x[\da-f]+\]\+b\[0x[\da-f]+\]\]\(\),f=a\[b\[0x[\da-f]+\]\+b\[0x[\da-f]+\]\]\(\)/,
  /var f;g\(this\[b\[0x[\da-f]+\]\+b\[0x[\da-f]+\]\]\[b\[0x[\da-f]+\]\]\(\[this\[/,
  /0x[\da-f]+\]\+b\[0x[\da-f]+\]\+b\[0x[\da-f]+\]\+b\[0x[\da-f]+\]\]\(\),a\[b\[0x[\da-f]+\]\]\(d,function\(\)/,
  /\]\(\)\(\);if\(q!==void b\[0x[\da-f]+\]\)\{p=\[\]\[b\[0x[\da-f]+\]\]\(bA\(p\),bA\(q\)\)/,
];

// VM opcode operand widths (-1 = variable length, handled separately).
const OPERAND_WIDTH = {
  2: 2, 3: 9, 4: 5, 10: 3, 11: -1, 12: 2, 14: -1, 15: 2, 16: 0,
  17: 5, 18: 4, 19: 5, 20: -1, 21: 3, 22: 9, 23: 1,
  50: 3, 51: 3, 52: 3, 53: 3, 54: 3, 55: 3, 56: 3, 57: 3,
  100: 3, 101: 3, 102: 3, 103: 3,
};

export const CHALLENGE_RE = /id="challenge" type="hidden" value="(.*?)"/;
export const CAPTCHA_RE = /id="captcha-input" type="hidden" value="(.*?)"/;
const B64_LITERAL_RE = /"[A-Za-z0-9+/=]{800,}"/g;
const INLINE_SCRIPT_MARKER = "<script>(function()";

/** Longest base64 string literal in the script = VM bytecode. */
export function extractBytecode(script) {
  const matches = script.match(B64_LITERAL_RE);
  if (!matches || !matches.length) return null;
  let best = "";
  for (const lit of matches) if (lit.length > best.length) best = lit;
  const b64 = best.slice(1, -1);
  const raw = lenientB64Decode(b64).toString("latin1");
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    let c = raw.charCodeAt(i);
    if (c > 255) {
      out.push(c & 255);
      c >>= 8;
    }
    out.push(c);
  }
  return out;
}

/** Walk VM instructions and return the first LOADSTR containing '*'. */
export function readBrowser2Template(script) {
  const bc = extractBytecode(script);
  if (!bc || !bc.length) return null;
  let pc = 0;
  const byte = () => bc[pc++];
  const readStr = () => {
    const n = (byte() << 8) || byte();
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(byte());
    return s;
  };
  while (pc < bc.length && pc < 4096) {
    const op = byte();
    if (op === 1) {
      byte();
      const s = readStr();
      if (s.indexOf("*") !== -1) return s;
      continue;
    }
    if (op === 13) {
      pc += 5;
      pc += 1 + bc[pc];
      continue;
    }
    if (op === 5) {
      byte();
      pc += 1 + bc[pc];
      continue;
    }
    const w = OPERAND_WIDTH[op];
    if (w === undefined) return null;
    if (w >= 0) {
      pc += w;
      continue;
    }
    if (op === 11) {
      pc += 3;
      pc += 1 + bc[pc];
      continue;
    }
    if (op === 14) {
      byte();
      pc += 1 + bc[pc];
      continue;
    }
    if (op === 20) {
      pc += 5;
      pc += 1 + bc[pc];
      continue;
    }
  }
  return null;
}

export function computeCols(script) {
  return FRAME_PATTERNS.map((re) => {
    const m = re.exec(script);
    return m ? m.index + 1 : -1; // V8 columns are 1-based
  });
}

function isLoopbackPage(pageUrl) {
  try {
    const u = new URL(pageUrl);
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch {
    return false;
  }
}

/** Parse the external challenge script tag, if present. */
export function findExternalScriptURL(html, pageUrl = "https://www.ozon.ru/") {
  const re = /<script[^>]+src="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const src = m[1];
    if (/abt-challenge\/.*\.js/i.test(src)) {
      try {
        const url = new URL(src, pageUrl || "https://www.ozon.ru/");
        if (url.protocol === "https:" && /(^|\.)ozone\.ru$|(^|\.)ozon\.ru$/i.test(url.hostname)) {
          return url.href;
        }
        // Loopback mock only (simulator integration tests).
        if (isLoopbackPage(pageUrl) && isLoopbackPage(url.href)) return url.href;
      } catch {
        // ignore malformed URL
      }
    }
  }
  return null;
}

/** Parse the challenge HTML that carries an inline obfuscated script. */
export function parsePage(html, { pageUrl } = {}) {
  const m = CHALLENGE_RE.exec(html);
  const challenge = m ? m[1] : null;
  const lines = String(html).split("\n");
  let scriptLine = -1;
  let script = "";
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].indexOf(INLINE_SCRIPT_MARKER) !== -1) {
      scriptLine = i + 1;
      script = lines[i];
      break;
    }
  }
  return {
    challenge,
    scriptLine,
    cols: script ? computeCols(script) : FRAME_PATTERNS.map(() => -1),
    template: script ? readBrowser2Template(script) : null,
    scriptSrc: script ? null : findExternalScriptURL(html, pageUrl),
    inline: Boolean(script),
  };
}

/** Parse an external challenge script (CDN script_vXX_Y.js). */
export function parseScript(scriptText) {
  const script = String(scriptText);
  return {
    scriptLine: 1,
    cols: computeCols(script),
    template: readBrowser2Template(script),
  };
}

export function isJsChallenge(text) {
  return typeof text === "string" && CHALLENGE_RE.test(text);
}

export function isCaptchaChallenge(text) {
  return typeof text === "string" && CAPTCHA_RE.test(text);
}
