// Antigravity OS common settings and feature flags (AG-22).
//
// Antigravity is disabled by default. Administrators must explicitly enable
// the master switch (`enabled`) and each supported feature flag. Legacy Pocket
// settings keys are migrated into the OS common schema without enabling
// unsupported features or bypassing validation.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const ANTIGRAVITY_SETTINGS_VERSION = 1;

export const ANTIGRAVITY_SUPPORTED_FEATURES = Object.freeze([
  "health",
  "models",
  "conversations",
  "plugins",
  "chat",
  "launch",
  "remote"
]);

const SUPPORTED_FEATURE_SET = new Set(ANTIGRAVITY_SUPPORTED_FEATURES);
const ALLOWED_MODES = new Set(["accept-edits", "auto", "plan"]);
const ALLOWED_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "enabled",
  "features",
  "defaultModel",
  "defaultMode",
  "defaultEffort",
  "sandbox"
]);

export const LEGACY_POCKET_KEY_MAP = Object.freeze({
  "pocket.antigravity.enabled": "enabled",
  "pocket.antigravity.features": "features",
  "pocket.antigravity.defaultModel": "defaultModel",
  "pocket.antigravity.defaultMode": "defaultMode",
  "pocket.antigravity.defaultEffort": "defaultEffort",
  "pocket.antigravity.sandbox": "sandbox",
  antigravity_enabled: "enabled",
  antigravity_features: "features"
});

export class AntigravitySettingsError extends Error {
  constructor(message, status = 400, code = "invalid_setting") {
    super(message);
    this.name = "AntigravitySettingsError";
    this.status = status;
    this.code = code;
  }
}

export function defaultAntigravityFeatures() {
  const features = {};
  for (const name of ANTIGRAVITY_SUPPORTED_FEATURES) features[name] = false;
  return features;
}

export function defaultAntigravitySettings() {
  return {
    version: ANTIGRAVITY_SETTINGS_VERSION,
    enabled: false,
    features: defaultAntigravityFeatures(),
    defaultModel: null,
    defaultMode: null,
    defaultEffort: null,
    sandbox: false,
    migratedFromLegacy: false,
    updatedAt: null
  };
}

function cloneSettings(settings) {
  return {
    version: settings.version,
    enabled: settings.enabled,
    features: { ...settings.features },
    defaultModel: settings.defaultModel,
    defaultMode: settings.defaultMode,
    defaultEffort: settings.defaultEffort,
    sandbox: settings.sandbox,
    migratedFromLegacy: Boolean(settings.migratedFromLegacy),
    updatedAt: settings.updatedAt ?? null
  };
}

function validateModel(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") {
    throw new AntigravitySettingsError("defaultModel must be a string or null", 400, "invalid_model");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || trimmed.startsWith("-") || CONTROL_CHARS.test(trimmed)) {
    throw new AntigravitySettingsError("defaultModel is invalid", 400, "invalid_model");
  }
  return trimmed;
}

function validateChoice(value, allowed, fieldName) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new AntigravitySettingsError(`${fieldName} is invalid`, 400, `invalid_${fieldName}`);
  }
  return value;
}

/** Validate a partial OS settings update from an admin request. */
export function validateAntigravitySettingsUpdate(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new AntigravitySettingsError("Settings update must be an object", 400, "invalid_payload");
  }
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new AntigravitySettingsError(`Unknown Antigravity setting: ${key}`, 400, "unknown_setting");
    }
    if (key === "enabled" || key === "sandbox") {
      if (typeof value !== "boolean") {
        throw new AntigravitySettingsError(`${key} must be a boolean`, 400, "invalid_type");
      }
      clean[key] = value;
      continue;
    }
    if (key === "defaultModel") {
      clean.defaultModel = validateModel(value);
      continue;
    }
    if (key === "defaultMode") {
      clean.defaultMode = validateChoice(value, ALLOWED_MODES, "defaultMode");
      continue;
    }
    if (key === "defaultEffort") {
      clean.defaultEffort = validateChoice(value, ALLOWED_EFFORTS, "defaultEffort");
      continue;
    }
    if (key === "features") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new AntigravitySettingsError("features must be an object", 400, "invalid_type");
      }
      const cleanFeatures = {};
      for (const [feature, flag] of Object.entries(value)) {
        if (!SUPPORTED_FEATURE_SET.has(feature)) {
          throw new AntigravitySettingsError(
            `Unsupported Antigravity feature flag: ${feature}`,
            400,
            "unsupported_feature"
          );
        }
        if (typeof flag !== "boolean") {
          throw new AntigravitySettingsError(`Feature flag ${feature} must be a boolean`, 400, "invalid_type");
        }
        cleanFeatures[feature] = flag;
      }
      clean.features = cleanFeatures;
    }
  }
  return clean;
}

/**
 * Migrate legacy Pocket settings keys into the OS common Antigravity schema.
 * Unknown or unsupported features are dropped; invalid values fall back safely.
 */
export function migrateLegacyAntigravitySettings(raw) {
  const base = defaultAntigravitySettings();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { settings: base, migrated: false };
  }

  let migrated = false;
  const mapped = {};

  for (const [key, value] of Object.entries(raw)) {
    if (Object.prototype.hasOwnProperty.call(LEGACY_POCKET_KEY_MAP, key)) {
      mapped[LEGACY_POCKET_KEY_MAP[key]] = value;
      migrated = true;
    } else if (ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      mapped[key] = value;
    }
  }

  if (typeof mapped.enabled === "boolean") {
    base.enabled = mapped.enabled;
  }
  if (typeof mapped.sandbox === "boolean") {
    base.sandbox = mapped.sandbox;
  }
  if (mapped.features && typeof mapped.features === "object" && !Array.isArray(mapped.features)) {
    for (const [feature, flag] of Object.entries(mapped.features)) {
      if (SUPPORTED_FEATURE_SET.has(feature) && typeof flag === "boolean") {
        base.features[feature] = flag;
      }
    }
  }
  try {
    base.defaultModel = validateModel(mapped.defaultModel);
  } catch {
    base.defaultModel = null;
  }
  try {
    base.defaultMode = validateChoice(mapped.defaultMode, ALLOWED_MODES, "defaultMode");
  } catch {
    base.defaultMode = null;
  }
  try {
    base.defaultEffort = validateChoice(mapped.defaultEffort, ALLOWED_EFFORTS, "defaultEffort");
  } catch {
    base.defaultEffort = null;
  }

  if (typeof raw.updatedAt === "string") {
    base.updatedAt = raw.updatedAt;
  }
  base.migratedFromLegacy = migrated || Boolean(raw.migratedFromLegacy);
  return { settings: base, migrated };
}

async function writeAtomicJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tmpPath, filePath);
}

export function createAntigravitySettingsStore({ filePath } = {}) {
  let state = defaultAntigravitySettings();
  let loaded = false;

  async function load() {
    if (!filePath) {
      loaded = true;
      return cloneSettings(state);
    }
    try {
      const rawText = await readFile(filePath, "utf8");
      const parsed = JSON.parse(rawText);
      const { settings, migrated } = migrateLegacyAntigravitySettings(parsed);
      state = settings;
      loaded = true;
      if (migrated || parsed?.version !== ANTIGRAVITY_SETTINGS_VERSION) {
        state.updatedAt = state.updatedAt || new Date().toISOString();
        await writeAtomicJson(filePath, state);
      }
    } catch (error) {
      if (error?.code === "ENOENT") {
        state = defaultAntigravitySettings();
        loaded = true;
      } else {
        throw error;
      }
    }
    return cloneSettings(state);
  }

  async function ensureLoaded() {
    if (!loaded) await load();
  }

  function get() {
    return cloneSettings(state);
  }

  async function update(patch, { admin = false } = {}) {
    if (!admin) {
      throw new AntigravitySettingsError(
        "Administrator permission is required to modify Antigravity settings",
        403,
        "admin_required"
      );
    }
    await ensureLoaded();
    const clean = validateAntigravitySettingsUpdate(patch);
    const next = cloneSettings(state);
    if (Object.prototype.hasOwnProperty.call(clean, "enabled")) next.enabled = clean.enabled;
    if (Object.prototype.hasOwnProperty.call(clean, "sandbox")) next.sandbox = clean.sandbox;
    if (Object.prototype.hasOwnProperty.call(clean, "defaultModel")) next.defaultModel = clean.defaultModel;
    if (Object.prototype.hasOwnProperty.call(clean, "defaultMode")) next.defaultMode = clean.defaultMode;
    if (Object.prototype.hasOwnProperty.call(clean, "defaultEffort")) next.defaultEffort = clean.defaultEffort;
    if (clean.features) {
      next.features = { ...next.features, ...clean.features };
    }
    next.updatedAt = new Date().toISOString();
    state = next;
    if (filePath) {
      await writeAtomicJson(filePath, state);
    }
    return cloneSettings(state);
  }

  function isFeatureEnabled(feature) {
    if (!state.enabled) return false;
    if (!SUPPORTED_FEATURE_SET.has(feature)) return false;
    return state.features[feature] === true;
  }

  function assertFeatureEnabled(feature) {
    if (!state.enabled) {
      throw new AntigravitySettingsError(
        "Antigravity is disabled in OS common settings",
        403,
        "antigravity_disabled"
      );
    }
    if (!SUPPORTED_FEATURE_SET.has(feature)) {
      throw new AntigravitySettingsError(
        `Unsupported Antigravity feature: ${feature}`,
        403,
        "unsupported_feature"
      );
    }
    if (state.features[feature] !== true) {
      throw new AntigravitySettingsError(
        `Antigravity feature '${feature}' is disabled`,
        403,
        "antigravity_feature_disabled"
      );
    }
  }

  return {
    load,
    ensureLoaded,
    get,
    update,
    isFeatureEnabled,
    assertFeatureEnabled
  };
}

export function createAntigravityFeatureGate(settingsStore, feature) {
  return async function gate() {
    await settingsStore.ensureLoaded();
    settingsStore.assertFeatureEnabled(feature);
  };
}
