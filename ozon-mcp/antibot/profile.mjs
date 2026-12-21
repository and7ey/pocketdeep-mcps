/**
 * Browser profile used for the ABT JS-challenge request and fingerprint.
 *
 * The baseline matches the real Edge 151 / Windows capture embedded in
 * fp_base.json (identity transform: applying this profile to fp_base changes
 * nothing except filling runtime fields). The UA here MUST match the
 * `user-agent` header sent with the challenged request, because browser_2's
 * CRC32 and sec-ch-ua are derived from it.
 */
export const BASELINE_PROFILE = Object.freeze({
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36 Edg/151.0.0.0",
  appVersion: "5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36 Edg/151.0.0.0",
  major: 151,
  edgeFull: "151.0.4129.59",
  chromiumFull: "151.0.7922.72",
  platformVersion: "19.0.0",
  architecture: "x86",
  bitness: "64",
  viewportWidth: 1912,
  viewportHeight: 914,
  outerWidth: 1928,
  outerHeight: 1002,
  unmaskedVendor: "Google Inc. (NVIDIA)",
  unmaskedRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Ti SUPER (0x00002705) Direct3D11 vs_5_0 ps_5_0, D3D11)",
  hardwareConcurrency: 24,
  deviceMemory: 32,
  grease: ["Not=A?Brand", "99"],
  brands: [
    { brand: "Not=A?Brand", version: "99" },
    { brand: "Microsoft Edge", version: "151" },
    { brand: "Chromium", version: "151" },
  ],
  fullVersionList: [
    { brand: "Not=A?Brand", version: "99.0.0.0" },
    { brand: "Microsoft Edge", version: "151.0.4129.59" },
    { brand: "Chromium", version: "151.0.7922.72" },
  ],
});

export function secChUa(profile = BASELINE_PROFILE) {
  return profile.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
}

/** Navigation/request headers tied to the profile (must match fp fields). */
export function navHeaders(profile = BASELINE_PROFILE) {
  return {
    "user-agent": profile.userAgent,
    "sec-ch-ua": secChUa(profile),
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
  };
}

function setExisting(obj, key, value) {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) {
    throw new Error(`fp_base has no key ${JSON.stringify(key)}`);
  }
  obj[key] = value;
}

/** Apply profile fields across the fingerprint, keeping everything consistent. */
export function applyProfile(fp, profile = BASELINE_PROFILE) {
  fp.user_agent = profile.userAgent;

  const hev = fp.hev;
  setExisting(hev, "architecture", profile.architecture);
  setExisting(hev, "bitness", profile.bitness);
  setExisting(hev, "brands", profile.brands);
  setExisting(hev, "fullVersionList", profile.fullVersionList);
  setExisting(hev, "platformVersion", profile.platformVersion);
  setExisting(hev, "uaFullVersion", profile.edgeFull);

  const nav = fp.navigator["@proto:Navigator"];
  setExisting(nav, "@get:userAgent", profile.userAgent);
  setExisting(nav, "@get:appVersion", profile.appVersion);
  setExisting(nav, "@get:hardwareConcurrency", profile.hardwareConcurrency);
  setExisting(nav, "@get:deviceMemory", profile.deviceMemory);

  const w = profile.viewportWidth;
  const h = profile.viewportHeight;
  const scr = fp.screen_1["@proto:Screen"];
  for (const k of ["@get:height", "@get:availHeight"]) setExisting(scr, k, h);
  for (const k of ["@get:width", "@get:availWidth"]) setExisting(scr, k, w);

  const s2 = fp.screen_2;
  setExisting(s2, "tiWidth", w);
  setExisting(s2, "tiHeight", h);
  setExisting(s2, "toWidth", profile.outerWidth);
  setExisting(s2, "toHeight", profile.outerHeight);
  setExisting(s2, "scw", w);
  setExisting(s2, "sch", h);
  const dbcr = s2.dbcr;
  setExisting(dbcr, "width", w);
  setExisting(dbcr, "height", h);
  setExisting(dbcr, "right", w);
  setExisting(dbcr, "bottom", h);

  const vv = fp.screen_3["@val:wv"]["@proto:VisualViewport"];
  setExisting(vv, "@get:width", w);
  setExisting(vv, "@get:height", h);

  const wg = fp.webgl;
  setExisting(wg, "unmasked_vendor", profile.unmaskedVendor);
  setExisting(wg, "unmasked_renderer", profile.unmaskedRenderer);
}
