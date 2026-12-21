/** Pure parsers for Ozon composer-api payloads (no network, no secrets). */

export const SEARCH_SORTS = {
  popular: "",
  new: "new",
  cheap: "price",
  expensive: "price_desc",
  rating: "rating",
  discount: "discount",
};

export const REVIEW_SORTS = {
  usefulness_desc: "usefulness_desc",
  published_at_desc: "usefulness_desc",
  score_desc: "score_desc",
  score_asc: "score_asc",
  recent: "usefulness_desc",
  default: "usefulness_desc",
  best: "score_desc",
  highest: "score_desc",
  worst: "score_asc",
  lowest: "score_asc",
  complaints: "score_asc",
};

const ALLOWED_REVIEW_SORTS = new Set(["usefulness_desc", "score_desc", "score_asc"]);

export function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function findWidget(widgets, prefix) {
  if (!widgets || typeof widgets !== "object") return {};
  for (const [key, value] of Object.entries(widgets)) {
    if (!key.startsWith(prefix)) continue;
    const parsed = parseMaybeJson(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  }
  return {};
}

export function coercePrice(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(/\u00a0|\u202f|\u2009/g, " ")
    .replace(/[^\d\s.,]/g, "")
    .trim();
  const match = cleaned.match(/\d[\d\s]*(?:[.,]\d+)?/);
  if (!match) return null;
  const normalized = match[0].replace(/\s+/g, "").replace(",", ".");
  const n = Number(normalized);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function coerceRating(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 && value <= 5 ? value : null;
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(",", ".");
  if (!/^\d(?:\.\d+)?$/.test(normalized)) return null;
  const n = Number(normalized);
  return Number.isFinite(n) && n >= 0 && n <= 5 ? n : null;
}

export function coerceCount(value) {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null;
  if (typeof value !== "string") return null;
  if (/тыс/i.test(value)) return null;
  const match = value.replace(/\u00a0|\u202f/g, " ").match(/\d[\d\s]*/);
  if (!match) return null;
  const n = Number(match[0].replace(/\s+/g, ""));
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function firstPhoto(value, depth = 0) {
  if (depth >= 6) return "";
  if (typeof value === "string") {
    let raw = value.startsWith("//") ? "https:" + value : value;
    try {
      const url = new URL(raw);
      if (
        url.protocol !== "https:" ||
        !url.hostname ||
        url.username ||
        url.password ||
        raw.length > 2048 ||
        /[\u0000-\u0020]/.test(raw)
      ) {
        return "";
      }
      if (url.hostname === "ir.ozone.ru" && !url.search) {
        const m = url.pathname.match(
          /^(\/s3\/multimedia[^/]*)\/(?:(?:w?c)(\d{1,4})\/)?(\d+\.(?:jpg|jpeg|png|webp))$/i,
        );
        if (m && (m[2] === undefined || Number(m[2]) > 250)) {
          return `${url.origin}${m[1]}/wc250/${m[3]}`;
        }
      }
      return raw;
    } catch {
      return "";
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 8)) {
      const found = firstPhoto(entry, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (value && typeof value === "object") {
    const keys = ["thumbnail", "src", "link", "url", "imageUrl", "image", "default", "web", "original"];
    for (const key of keys) {
      if (key in value) {
        const found = firstPhoto(value[key], depth + 1);
        if (found) return found;
      }
    }
    for (const key of ["208x156", "236x177", "320x240", "432x324", "640x480"]) {
      if (key in value) {
        const found = firstPhoto(value[key], depth + 1);
        if (found) return found;
      }
    }
  }
  return "";
}

function isStockLabel(text) {
  const label = text.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
  return (
    label.includes("осталось") ||
    label.includes("шт") ||
    new Set([
      "нет в наличии",
      "нет на складе",
      "товар закончился",
      "распродано",
      "в наличии",
      "есть в наличии",
    ]).has(label)
  );
}

function productLink(link) {
  if (typeof link !== "string") return null;
  const m = link.match(/\/product\/(?:[^/?#]*-)?(\d+)(?:[/?#]|$)/);
  if (!m) return null;
  const id = m[1];
  return { sku: id, canonical_path: `/product/${id}/`, url: `https://www.ozon.ru/product/${id}/` };
}

export function parseSearchTile(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return {};
  const rawSku = item.sku ?? item.id;
  const out = { price_kind: null };
  if ((typeof rawSku === "string" || typeof rawSku === "number") && typeof rawSku !== "boolean") {
    out.sku = String(rawSku);
  }
  const link = productLink(item.action?.link);
  if (link) {
    out.url = link.url;
    out.canonical_path = link.canonical_path;
    out.card_input = link.canonical_path;
  }
  const images = item.tileImage && typeof item.tileImage === "object" ? item.tileImage.items : null;
  if (Array.isArray(images)) {
    const first = images.find((entry) => entry && entry.type === "image");
    out.image_url = firstPhoto(first?.image);
    if (!out.image_url) {
      out.image_url = images.slice(0, 10).map((entry) => firstPhoto(entry?.image)).find(Boolean) || "";
    }
  } else {
    out.image_url = "";
  }

  let title = null;
  let priceText = null;
  let priceOriginalText = null;
  let ratingText = null;
  let ratingCount = null;
  let stockLabel = null;
  const mainState = Array.isArray(item.mainState) ? item.mainState : [];

  for (const atom of mainState) {
    if (!atom || typeof atom !== "object") continue;
    const type = atom.type;
    if (type === "textAtom") {
      const text = atom.textAtom?.text;
      if (!title && typeof text === "string") title = text;
    } else if (type === "textDS") {
      const inner = atom.textDS && typeof atom.textDS === "object" ? atom.textDS : {};
      const text = inner.text;
      const autoId = inner.testInfo?.automatizationId;
      if (typeof text === "string" && !title && (atom.id === "name" || autoId === "tile-name")) {
        title = text;
      } else if (typeof text === "string" && !stockLabel && isStockLabel(text)) {
        stockLabel = text;
      }
    } else if (type === "priceV2") {
      const pv = atom.priceV2 && typeof atom.priceV2 === "object" ? atom.priceV2 : {};
      let entries = Array.isArray(pv.price)
        ? pv.price.filter((e) => e && typeof e.text === "string" && e.text)
        : [];
      const struck = entries.filter((e) => e.textStyle === "ORIGINAL_PRICE");
      if (struck.length) {
        entries = [...(entries.filter((e) => e.textStyle !== "ORIGINAL_PRICE").slice(0, 1)), struck[0]];
      }
      if (entries.length && !priceText) {
        priceText = entries[0].text;
        if (pv.priceStyle?.styleType === "CARD_PRICE") out.price_kind = "card";
      }
      if (entries.length >= 2 && !priceOriginalText) priceOriginalText = entries[1].text;
    } else if (type === "labelList") {
      const items = Array.isArray(atom.labelList?.items) ? atom.labelList.items : [];
      for (const entry of items) {
        if (typeof entry?.title === "string" && isStockLabel(entry.title)) stockLabel = entry.title;
      }
    } else if (type === "labelListV2") {
      const llv2 = atom.labelListV2 && typeof atom.labelListV2 === "object" ? atom.labelListV2 : {};
      const autoId = llv2.testInfo?.automatizationId || "";
      if (autoId && autoId !== "tile-list-rating") continue;
      const items = Array.isArray(llv2.items) ? llv2.items : [];
      for (const sub of items) {
        if (!sub || sub.type !== "text") continue;
        const txt = sub.text?.text;
        if (typeof txt !== "string" || !txt) continue;
        if (ratingText === null && /^\d[.,]\d+$/.test(txt.trim())) {
          ratingText = txt;
        } else if (ratingCount === null) {
          ratingCount = coerceCount(txt);
        }
      }
    }
  }

  out.title = title;
  out.price = coercePrice(priceText);
  const original = coercePrice(priceOriginalText);
  out.price_original = original !== null && (out.price === null || original > out.price) ? original : null;
  out.price_text = priceText || null;
  out.rating = coerceRating(ratingText);
  out.rating_count = ratingCount;
  out.stock = stockLabel;
  return out;
}

export function parseSearchPayload(payload) {
  const items = [];
  const seen = new Set();
  const warnings = [];
  const widgets = payload && typeof (payload.widgetStates ?? payload.widgets) === "object" ? (payload.widgetStates ?? payload.widgets) : {};
  for (const [key, value] of Object.entries(widgets)) {
    if (!key.startsWith("tileGridDesktop-")) continue;
    const data = parseMaybeJson(value);
    if (!data || typeof data !== "object" || !Array.isArray(data.items)) continue;
    for (const rawItem of data.items.slice(0, 50)) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const tile = parseSearchTile(rawItem);
      if (!tile.sku || !tile.title) continue;
      if (seen.has(tile.sku)) continue;
      seen.add(tile.sku);
      items.push(tile);
    }
  }
  if (!items.length) warnings.push("no_items: Ozon returned no parseable product tiles (layout drift or empty page)");
  const withoutPrice = items.filter((it) => it.price === null).length;
  if (withoutPrice) warnings.push(`price_missing: ${withoutPrice}/${items.length} items have no parsed RUB price`);
  return { items, warnings };
}

export function parseCardPayload(payload) {
  const widgets = payload && typeof (payload.widgetStates ?? payload.widgets) === "object" ? (payload.widgetStates ?? payload.widgets) : {};
  const out = {};
  let websalePrice = false;
  for (const [key, raw] of Object.entries(widgets)) {
    const data = parseMaybeJson(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    if (key.startsWith("webGallery")) {
      out.image_url = firstPhoto(data.coverImage) || firstPhoto(data.images) || "";
    } else if (key.startsWith("webPrice")) {
      if (typeof data.isAvailable === "boolean") {
        out.is_available = data.isAvailable;
        if (data.isAvailable === false && websalePrice) {
          delete out.price;
          delete out.price_original;
          websalePrice = false;
        }
      }
      if ((!("price" in out) || websalePrice) && (data.price || data.cardPrice)) {
        const p = coercePrice(data.price);
        const orig = coercePrice(data.originalPrice);
        out.price = p;
        out.card_price = coercePrice(data.cardPrice);
        out.price_original = orig !== null && (p === null || orig > p) ? orig : null;
        websalePrice = false;
      }
    } else if (key.startsWith("webSale")) {
      const tracking = data.cellTrackingInfo?.product;
      if (tracking && typeof tracking === "object" && !("price" in out) && out.is_available !== false) {
        const cur = tracking.finalPrice ?? tracking.price;
        if (cur !== null && cur !== undefined) {
          const p = coercePrice(cur);
          const orig = coercePrice(tracking.price);
          out.price = p;
          out.price_original = orig !== null && (p === null || orig > p) ? orig : null;
          websalePrice = true;
          if (!("is_available" in out) && data.offer && typeof data.offer === "object") {
            out.is_available = typeof data.offer.isAvailable === "boolean" ? data.offer.isAvailable : undefined;
          }
        }
      }
    } else if (key.startsWith("webReviewProductScore")) {
      out.rating_score = typeof data.totalScore === "number" ? data.totalScore : coerceRating(data.totalScore);
      out.rating_count = coerceCount(data.reviewsCount);
    } else if (key.startsWith("webStickyProducts") || key.startsWith("webProductHeading")) {
      if (!out.title && typeof data.title === "string") out.title = data.title;
      const seller = data.seller && typeof data.seller === "object" ? data.seller : null;
      if (seller && Object.keys(seller).length && !out.seller) {
        out.seller = { name: seller.name ?? null, link: seller.link ?? null };
      }
    } else if (key.startsWith("webShortCharacteristics")) {
      out.characteristics = Array.isArray(data.characteristics) ? data.characteristics.slice(0, 30) : [];
    }
  }
  return out;
}

function tsToIso(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const ms = n > 1e11 ? n : n * 1000;
  try {
    return new Date(ms).toISOString().replace(".000Z", "Z");
  } catch {
    return null;
  }
}

function reviewText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.text === "string") return value.text;
  return "";
}

function reviewItemId(value) {
  if (typeof value === "number") return Number.isInteger(value) && value > 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function parseReviewItem(raw) {
  const content = raw?.content && typeof raw.content === "object" ? raw.content : {};
  const usefulness = raw?.usefulness && typeof raw.usefulness === "object" ? raw.usefulness : {};
  const photos = content.photos;
  return {
    score: content.score ?? null,
    text: reviewText(content.comment).slice(0, 1500),
    positive: reviewText(content.positive).slice(0, 500),
    negative: reviewText(content.negative).slice(0, 500),
    useful: usefulness.useful ?? null,
    photos: Array.isArray(photos) ? photos.length : 0,
    date: tsToIso(raw?.publishedAt ?? raw?.createdAt),
    item_id: reviewItemId(raw?.itemId),
  };
}

export function safeReviewPagePath(sku, nextButton) {
  if (typeof nextButton !== "string" || !nextButton.startsWith("?")) return null;
  const qs = new URLSearchParams(nextButton.slice(1));
  const page = qs.get("page") || "";
  const pageKey = qs.get("page_key") || "";
  const sort = qs.get("sort") || "usefulness_desc";
  if (!/^\d+$/.test(page) || Number(page) < 1 || Number(page) > 1000) return null;
  if (!/^[A-Za-z0-9_=-]+$/.test(pageKey)) return null;
  if (!ALLOWED_REVIEW_SORTS.has(sort)) return null;
  return `/product/${sku}/reviews/?page=${page}&page_key=${pageKey}&sort=${sort}`;
}

export function parseReviewPage(payload, sku, requestedItemId) {
  const widgets = payload && typeof (payload.widgetStates ?? payload.widgets) === "object" ? (payload.widgetStates ?? payload.widgets) : {};
  const score = findWidget(widgets, "webReviewProductScore");
  const list = findWidget(widgets, "webListReviews");
  const paging = list.paging && typeof list.paging === "object" ? list.paging : {};
  const distribution = {};
  if (Array.isArray(score.score)) {
    for (const row of score.score) {
      if (!row || typeof row.title !== "string") continue;
      const stars = row.title.replace(/[^\d]/g, "");
      if (stars) distribution[stars] = row.value ?? null;
    }
  }
  const poolVariants = {};
  if (list.products && typeof list.products === "object" && !Array.isArray(list.products)) {
    for (const [variantSku, info] of Object.entries(list.products)) {
      if (info && typeof info.name === "string") poolVariants[String(variantSku)] = info.name.slice(0, 200);
    }
  }
  const reviews = [];
  const seen = new Set();
  for (const raw of Array.isArray(list.reviews) ? list.reviews : []) {
    if (!raw || typeof raw !== "object") continue;
    const uuid = raw.uuid ?? null;
    if (uuid !== null) {
      const key = String(uuid);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    reviews.push(parseReviewItem(raw));
  }
  const nextPath = paging.nextButton ? safeReviewPagePath(sku, paging.nextButton) : null;
  const badNext = Boolean(paging.nextButton) && !nextPath;
  return {
    requested_item_id: requestedItemId,
    rating_score: typeof score.totalScore === "number" ? score.totalScore : coerceRating(score.totalScore),
    reviews_count: coerceCount(score.reviewsCount) ?? coerceCount(paging.total),
    distribution,
    reviews,
    next_path: nextPath,
    bad_next_button: badNext,
    pool_variants: poolVariants,
  };
}
