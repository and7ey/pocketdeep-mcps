/**
 * Per-request dynamic fingerprint values: collection timings, navigation
 * timeline, network quality and JS heap. Values are self-consistent: the
 * timeline is anchored at collectStart (taken before PoW) and the measured
 * PoW duration is included in the timings.
 */
const TIMING_RANGES = [
  ["challenge", 0.4, 0.7], ["user_agent", 0.2, 0.4], ["browser", 0.4, 0.7],
  ["props", 2.2, 4.6], ["screen_1", 1.3, 1.7], ["screen_2", 0.4, 0.6],
  ["screen_3", 0.6, 0.9], ["touch", 0.0, 0.2], ["battery", 0.2, 0.4],
  ["location", 0.2, 0.4], ["context", 0.4, 0.7], ["storage", 0.0, 0.2],
  ["hev", 0.2, 0.4], ["media_devices", 0.2, 0.4], ["navigator", 7.5, 9.5],
  ["performance", 1.2, 1.6], ["video", 0.2, 0.4], ["webgl", 15.0, 30.0],
  ["canvas", 25.0, 40.0], ["fn_1", 0.8, 1.2], ["fn_2", 0.2, 0.4],
  ["fn_3", 0.8, 1.2], ["tsnonce", 0.05, 0.15], ["pow", null, null],
  ["css", 1.0, 1.4], ["rtc", 400.0, 700.0], ["fonts", 80.0, 110.0],
  ["browser_2", 0.4, 0.6],
];

const PERF_EPS = 4.76837158203125e-8;

function randInt(rng, min, max) {
  return Math.floor(min + rng() * (max - min + 1));
}

function uniform(rng, lo, hi) {
  return lo + (hi - lo) * rng();
}

function perfMs(ms, rng) {
  return Math.round(ms * 10) / 10 + randInt(rng, -4, 2) * PERF_EPS;
}

function buildTimings(powMs, rng) {
  const out = {};
  for (const [key, lo, hi] of TIMING_RANGES) {
    out[key] = perfMs(key === "pow" ? powMs : uniform(rng, lo, hi), rng);
  }
  return out;
}

function buildTimeline(ts, collectStart, ctm, rng) {
  const nav = ts - randInt(rng, 1450, 2050);
  const fetchStart = nav + randInt(rng, 2, 8);
  const requestStart = fetchStart + randInt(rng, 2, 6);
  const responseStart = requestStart + randInt(rng, 520, 900);
  const responseEnd = responseStart + randInt(rng, 120, 320);
  const domLoading = responseStart + randInt(rng, 2, 10);
  const unloadEvent = domLoading - randInt(rng, 0, 2);
  const domInteractive = responseEnd + randInt(rng, 1, 6);
  const domComplete = domInteractive + randInt(rng, 300, 500);
  return {
    timeOrigin: nav + randInt(rng, 1, 9) / 10,
    jobStart: domLoading + randInt(rng, 1, 4),
    jobEnd: collectStart + Math.round(ctm) - randInt(rng, 150, 250),
    timing: {
      navigationStart: nav,
      redirectStart: 0,
      redirectEnd: 0,
      fetchStart,
      domainLookupStart: fetchStart,
      domainLookupEnd: fetchStart,
      connectStart: fetchStart,
      connectEnd: fetchStart,
      secureConnectionStart: 0,
      requestStart,
      responseStart,
      responseEnd,
      unloadEventStart: unloadEvent,
      unloadEventEnd: unloadEvent,
      domLoading,
      domInteractive,
      domContentLoadedEventStart: domInteractive,
      domContentLoadedEventEnd: domInteractive,
      domComplete,
      loadEventStart: domComplete,
      loadEventEnd: domComplete + randInt(rng, 1, 5),
    },
  };
}

function buildConnection(rng) {
  const rtt = randInt(rng, 11, 32) * 25;
  const downlink = Math.round(uniform(rng, 0.7, 1.7) / 0.05) * 0.05;
  const effectiveType = rtt >= 2000 ? "slow-2g" : rtt >= 1400 ? "2g" : rtt >= 270 ? "3g" : "4g";
  return { rtt, downlink: Number(downlink.toFixed(2)), effectiveType };
}

export function buildDynamic(powMs, collectStart = Date.now(), rng = Math.random) {
  const timings = buildTimings(powMs, rng);
  const total = Object.values(timings).reduce((a, b) => a + b, 0);
  const ctm = perfMs(total + uniform(rng, 150, 250), rng);

  let offset = 0;
  for (const [key] of TIMING_RANGES) {
    offset += timings[key];
    if (key === "tsnonce") break;
  }
  const ts = collectStart + Math.round(offset);
  const used = randInt(rng, 4_500_000, 8_000_000);
  return {
    ts,
    timings,
    ctm,
    timeline: buildTimeline(ts, collectStart, ctm, rng),
    connection: buildConnection(rng),
    memory: {
      limit: 4395630592,
      used,
      total: used + randInt(rng, 3_000_000, 7_000_000),
    },
  };
}
