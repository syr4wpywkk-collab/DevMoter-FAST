// Model catalogue metadata is not an invoice or proof of a free account.
const EXTRA_POSITIVE_COST_KEYS = [
  "reasoning",
  "image",
  "audio",
  "request",
  "web_search",
  "input_cache_read",
  "input_cache_write"
];

export function normalizeModelPricing(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const cost = {};
  for (const key of ["input", "output", "cache_read", "cache_write", ...EXTRA_POSITIVE_COST_KEYS]) {
    if (typeof value[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0) cost[key] = value[key];
  }
  const cache = value.cache;
  if (cache && typeof cache === "object" && !Array.isArray(cache)) {
    if (cost.cache_read === undefined && typeof cache.read === "number" && Number.isFinite(cache.read) && cache.read >= 0) cost.cache_read = cache.read;
    if (cost.cache_write === undefined && typeof cache.write === "number" && Number.isFinite(cache.write) && cache.write >= 0) cost.cache_write = cache.write;
  }
  return Object.keys(cost).length ? cost : null;
}

function classifySingleCostTier(value) {
  const cost = normalizeModelPricing(value);
  if (!cost) return "unknown";
  if (Object.values(cost).some(rate => rate > 0)) return "paid";
  for (const key of EXTRA_POSITIVE_COST_KEYS) {
    if (typeof value[key] === "number" && Number.isFinite(value[key]) && value[key] > 0) {
      return "paid";
    }
  }
  if (cost.input === 0 && cost.output === 0) return "free";
  return "unknown";
}

/**
 * Explicit three-way pricing classification ("free" | "paid" | "unknown").
 * Fail-closed: missing, malformed, partial, or unverified pricing is "unknown";
 * any positive rate on any field or surcharge tier is "paid".
 */
export function classifyModelPricing(value) {
  if (Array.isArray(value)) {
    if (!value.length) return "unknown";
    let sawUnknown = false;
    for (const tier of value) {
      const classification = classifySingleCostTier(tier);
      if (classification === "paid") return "paid";
      if (classification === "unknown") sawUnknown = true;
    }
    return sawUnknown ? "unknown" : "free";
  }
  return classifySingleCostTier(value);
}

export function describeModelPricing(value) {
  const cost = normalizeModelPricing(Array.isArray(value) ? value[0] : value);
  const tier = classifyModelPricing(value);
  const label = tier === "paid" ? "有料単価あり" : tier === "free" ? "基本単価0・無料保証なし" : "料金不明・無料とは未確認";
  const rates = cost ? Object.entries(cost).map(([key, rate]) => `${key}: ${rate}`).join(" / ") : "上流から料金情報を取得できていません";
  return { label, detail: `${label} · ${rates}。単価の単位・認証方式・契約・請求はproviderで確認してください。` };
}
