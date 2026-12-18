import { classifyModelPricing } from "../src/model-pricing.mjs";

const TRUTHY_FLAGS = new Set(["1", "true", "yes", "on"]);
const QUOTA_OR_BILLING_PATTERN = /\b(quota|free[\s_-]*tier|insufficient[\s_-]*quota|credit|credits|billing|payment[\s_-]*required|rate[\s_-]*limit|usage[\s_-]*limit|exhausted)\b/i;

const FALLBACK_MODEL_KEYS = [
  "fallback",
  "fallbacks",
  "fallbackModel",
  "fallbackModels",
  "modelFallback",
  "modelFallbacks",
  "backupModel",
  "models"
];

export class OpenCodeFreeOnlyError extends Error {
  constructor(message, { status = 403, code = "FREE_ONLY_REJECTED", pricingTier = "unknown", model = null } = {}) {
    super(message);
    this.name = "OpenCodeFreeOnlyError";
    this.status = status;
    this.code = code;
    this.pricingTier = pricingTier;
    this.model = model;
  }
}

function isTruthyFlag(value) {
  if (value === true || value === 1) return true;
  if (typeof value !== "string") return false;
  return TRUTHY_FLAGS.has(value.trim().toLowerCase());
}

export function parseFreeOnlyEnv(env = process.env) {
  return isTruthyFlag(env?.DEVMOTER_OPENCODE_FREE_ONLY);
}

export function isFreeOnlyHeaderEnabled(req) {
  const raw = req?.headers?.["x-pocket-free-only"];
  if (Array.isArray(raw)) return raw.some(isTruthyFlag);
  return isTruthyFlag(raw);
}

export function extractModelRef(value) {
  if (!value) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash >= trimmed.length - 1) return null;
    const providerID = trimmed.slice(0, slash).trim();
    const modelID = trimmed.slice(slash + 1).trim();
    return providerID && modelID ? { providerID, modelID } : null;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const providerID = String(value.providerID ?? value.providerId ?? value.provider ?? "").trim();
    const modelID = String(value.modelID ?? value.id ?? value.modelId ?? "").trim();
    return providerID && modelID ? { providerID, modelID } : null;
  }
  return null;
}

export function extractFallbackSignals(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { automaticFallbackEnabled: false, fallbackModels: [] };
  }

  const automaticFallbackEnabled = Boolean(
    isTruthyFlag(body.allowPaidFallback) ||
    isTruthyFlag(body.allowFallback) ||
    isTruthyFlag(body.allow_fallbacks) ||
    isTruthyFlag(body.provider?.allow_fallbacks) ||
    body.fallback === true ||
    String(body.route ?? "").trim().toLowerCase() === "fallback"
  );

  const fallbackModels = [];
  for (const key of FALLBACK_MODEL_KEYS) {
    const raw = body[key];
    if (raw === undefined || raw === null || raw === false) continue;
    if (key === "fallback" && raw === true) continue;
    const items = Array.isArray(raw) ? raw : [raw];
    for (const item of items) {
      if (item === undefined || item === null || item === false || item === "") continue;
      fallbackModels.push({ key, raw: item, ref: extractModelRef(item) });
    }
  }

  return { automaticFallbackEnabled, fallbackModels };
}

export function lookupCatalogModel(catalog, modelRef) {
  const providers = Array.isArray(catalog?.all) ? catalog.all : null;
  if (!providers || !modelRef?.providerID || !modelRef?.modelID) {
    return { found: false, pricingTier: "unknown", available: false, enabled: false, model: null };
  }

  const provider = providers.find(entry => entry && String(entry.id) === modelRef.providerID);
  if (!provider || !provider.models || typeof provider.models !== "object") {
    return { found: false, pricingTier: "unknown", available: false, enabled: false, model: null };
  }

  let model = null;
  if (Array.isArray(provider.models)) {
    model = provider.models.find(
      entry => entry && (String(entry.id ?? "") === modelRef.modelID || String(entry.modelID ?? "") === modelRef.modelID)
    ) || null;
  } else {
    model = provider.models[modelRef.modelID] || Object.values(provider.models).find(
      entry => entry && (String(entry.id ?? "") === modelRef.modelID || String(entry.modelID ?? "") === modelRef.modelID)
    ) || null;
  }

  if (!model || typeof model !== "object") {
    return { found: false, pricingTier: "unknown", available: false, enabled: false, model: null };
  }

  const computedTier = classifyModelPricing(model.cost);
  const pricingTier = (model.pricingTier === "paid" || computedTier === "paid")
    ? "paid"
    : (model.pricingTier === "unknown" || computedTier === "unknown")
      ? "unknown"
      : "free";
  const available = model.available !== false;
  const enabled = model.enabled !== false && model.status !== "unavailable";
  return { found: true, pricingTier, available, enabled, model };
}

export function isQuotaOrBillingExhaustionError(error, statusCode = null) {
  const status = Number(statusCode ?? error?.status ?? 0);
  if (status === 402 || status === 429) return true;
  const text = [error?.code, error?.message, error?.detail].filter(Boolean).join(" ");
  return QUOTA_OR_BILLING_PATTERN.test(text);
}

export function formatFreeOnlyErrorBody(error) {
  return {
    error: error.message,
    code: error.code || "FREE_ONLY_REJECTED",
    pricingTier: error.pricingTier || "unknown",
    freeOnly: true,
    ...(error.model ? { model: error.model } : {})
  };
}

export function createOpenCodeFreeOnlyGuard({
  enabled = false,
  loadCatalog,
  invalidateCatalog = null,
  resolveSession = null
} = {}) {
  const serverEnforced = Boolean(enabled);

  function isEnabled() {
    return serverEnforced;
  }

  function isActiveForRequest(req = null, body = null) {
    if (serverEnforced) return true;
    return isFreeOnlyHeaderEnabled(req) || isTruthyFlag(body?.freeOnly);
  }

  function assertModelAllowed(modelRef, { catalog, context = "request" } = {}) {
    if (!modelRef) {
      throw new OpenCodeFreeOnlyError(
        `Free-only mode requires an explicitly verified free model for ${context}`,
        { status: 403, code: "FREE_ONLY_MODEL_REQUIRED", pricingTier: "unknown" }
      );
    }

    const lookup = lookupCatalogModel(catalog, modelRef);
    const label = `${modelRef.providerID}/${modelRef.modelID}`;

    if (!lookup.found) {
      throw new OpenCodeFreeOnlyError(
        `Free-only mode rejected unknown model "${label}" (not present in verified catalog)`,
        { status: 403, code: "FREE_ONLY_MODEL_UNKNOWN", pricingTier: "unknown", model: modelRef }
      );
    }

    if (lookup.pricingTier === "paid") {
      throw new OpenCodeFreeOnlyError(
        `Free-only mode rejected paid model "${label}"`,
        { status: 403, code: "FREE_ONLY_MODEL_PAID", pricingTier: "paid", model: modelRef }
      );
    }

    if (lookup.pricingTier !== "free") {
      throw new OpenCodeFreeOnlyError(
        `Free-only mode rejected model "${label}" with unknown pricing`,
        { status: 403, code: "FREE_ONLY_MODEL_UNKNOWN", pricingTier: "unknown", model: modelRef }
      );
    }

    if (!lookup.available || !lookup.enabled) {
      throw new OpenCodeFreeOnlyError(
        `Free-only mode rejected unavailable free model "${label}" to prevent paid fallback`,
        { status: 403, code: "FREE_ONLY_MODEL_UNAVAILABLE", pricingTier: "free", model: modelRef }
      );
    }

    return { model: modelRef, pricingTier: "free", catalogModel: lookup.model };
  }

  async function assertRequestAllowed({
    req = null,
    body = null,
    sessionId = null,
    routeKind = "prompt",
    explicitModel = null
  } = {}) {
    if (!isActiveForRequest(req, body)) {
      return { active: false, model: null, pricingTier: null };
    }

    const { automaticFallbackEnabled, fallbackModels } = extractFallbackSignals(body);
    if (automaticFallbackEnabled) {
      throw new OpenCodeFreeOnlyError(
        "Free-only mode blocks automatic or paid model fallback",
        { status: 403, code: "FREE_ONLY_FALLBACK_FORBIDDEN", pricingTier: "unknown" }
      );
    }

    let catalog;
    try {
      catalog = typeof loadCatalog === "function" ? await loadCatalog() : null;
    } catch {
      catalog = null;
    }
    if (!catalog || !Array.isArray(catalog.all)) {
      throw new OpenCodeFreeOnlyError(
        "Free-only mode blocked execution because the model pricing catalog is unavailable",
        { status: 503, code: "FREE_ONLY_CATALOG_UNAVAILABLE", pricingTier: "unknown" }
      );
    }

    for (const candidate of fallbackModels) {
      if (!candidate.ref) {
        throw new OpenCodeFreeOnlyError(
          `Free-only mode rejected unverified fallback entry in "${candidate.key}"`,
          { status: 403, code: "FREE_ONLY_FALLBACK_FORBIDDEN", pricingTier: "unknown" }
        );
      }
      const lookup = lookupCatalogModel(catalog, candidate.ref);
      if (!lookup.found || lookup.pricingTier !== "free" || !lookup.available || !lookup.enabled) {
        const label = `${candidate.ref.providerID}/${candidate.ref.modelID}`;
        throw new OpenCodeFreeOnlyError(
          `Free-only mode rejected non-free fallback model "${label}" (${lookup.pricingTier})`,
          { status: 403, code: "FREE_ONLY_FALLBACK_FORBIDDEN", pricingTier: lookup.pricingTier, model: candidate.ref }
        );
      }
    }

    let modelRef = extractModelRef(explicitModel) || extractModelRef(body?.model);
    if (!modelRef && (routeKind === "prompt" || routeKind === "command") && sessionId && typeof resolveSession === "function") {
      try {
        const session = await resolveSession(sessionId);
        modelRef = extractModelRef(session?.model);
      } catch {
        modelRef = null;
      }
    }

    const verified = assertModelAllowed(modelRef, { catalog, context: routeKind });
    return { active: true, model: verified.model, pricingTier: verified.pricingTier };
  }

  function handleUpstreamError(error, statusCode = null) {
    if (!isQuotaOrBillingExhaustionError(error, statusCode)) {
      return { quotaExhausted: false };
    }
    try {
      invalidateCatalog?.();
    } catch {
      // Best-effort cache invalidation.
    }
    const status = Number(statusCode ?? error?.status ?? 0) === 402 ? 402 : 429;
    return {
      quotaExhausted: true,
      freeOnlyNoFallback: true,
      code: "FREE_QUOTA_EXHAUSTED",
      status
    };
  }

  return {
    isEnabled,
    isActiveForRequest,
    assertModelAllowed,
    assertRequestAllowed,
    handleUpstreamError
  };
}
