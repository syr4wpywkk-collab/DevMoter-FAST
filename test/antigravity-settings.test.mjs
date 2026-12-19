import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_SETTINGS_VERSION,
  ANTIGRAVITY_SUPPORTED_FEATURES,
  AntigravitySettingsError,
  createAntigravityFeatureGate,
  createAntigravitySettingsStore,
  migrateLegacyAntigravitySettings,
  validateAntigravitySettingsUpdate
} from "../server/antigravity-settings.mjs";

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-ag-settings-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("Antigravity defaults to disabled and rejects API feature gates", async () => {
  await withTempDir(async dir => {
    const filePath = join(dir, "antigravity-settings.json");
    const store = createAntigravitySettingsStore({ filePath });
    const initial = await store.load();

    assert.equal(initial.version, ANTIGRAVITY_SETTINGS_VERSION);
    assert.equal(initial.enabled, false);
    for (const feature of ANTIGRAVITY_SUPPORTED_FEATURES) {
      assert.equal(initial.features[feature], false);
      assert.equal(store.isFeatureEnabled(feature), false);
    }

    const chatGate = createAntigravityFeatureGate(store, "chat");
    await assert.rejects(
      () => chatGate(),
      error => error instanceof AntigravitySettingsError && error.status === 403 && error.code === "antigravity_disabled"
    );

    await assert.rejects(
      () => store.update({ enabled: true }, { admin: false }),
      error => error instanceof AntigravitySettingsError && error.status === 403 && error.code === "admin_required"
    );
  });
});

test("migrates legacy Pocket settings keys and drops unsupported features", async () => {
  await withTempDir(async dir => {
    const filePath = join(dir, "antigravity-settings.json");
    await writeFile(
      filePath,
      JSON.stringify({
        "pocket.antigravity.enabled": true,
        "pocket.antigravity.features": {
          health: true,
          chat: true,
          experimental_shell: true,
          models: "yes"
        },
        "pocket.antigravity.defaultModel": "gemini-2.5-pro",
        "pocket.antigravity.defaultMode": "plan",
        "pocket.antigravity.defaultEffort": "high",
        "pocket.antigravity.sandbox": true
      }),
      "utf8"
    );

    const store = createAntigravitySettingsStore({ filePath });
    const loaded = await store.load();

    assert.equal(loaded.version, ANTIGRAVITY_SETTINGS_VERSION);
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.migratedFromLegacy, true);
    assert.equal(loaded.features.health, true);
    assert.equal(loaded.features.chat, true);
    assert.equal(loaded.features.models, false);
    assert.equal(Object.prototype.hasOwnProperty.call(loaded.features, "experimental_shell"), false);
    assert.equal(loaded.defaultModel, "gemini-2.5-pro");
    assert.equal(loaded.defaultMode, "plan");
    assert.equal(loaded.defaultEffort, "high");
    assert.equal(loaded.sandbox, true);

    const persisted = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(persisted.version, ANTIGRAVITY_SETTINGS_VERSION);
    assert.equal(Object.prototype.hasOwnProperty.call(persisted, "pocket.antigravity.enabled"), false);

    const direct = migrateLegacyAntigravitySettings({
      antigravity_enabled: false,
      antigravity_features: { plugins: true, unknown: true },
      defaultMode: "invalid-mode"
    });
    assert.equal(direct.migrated, true);
    assert.equal(direct.settings.enabled, false);
    assert.equal(direct.settings.features.plugins, true);
    assert.equal(direct.settings.defaultMode, null);
  });
});

test("validates settings updates strictly", () => {
  assert.throws(
    () => validateAntigravitySettingsUpdate({ unknownKey: true }),
    error => error instanceof AntigravitySettingsError && error.code === "unknown_setting"
  );
  assert.throws(
    () => validateAntigravitySettingsUpdate({ features: { unsupported_flag: true } }),
    error => error instanceof AntigravitySettingsError && error.code === "unsupported_feature"
  );
  assert.throws(
    () => validateAntigravitySettingsUpdate({ enabled: "true" }),
    error => error instanceof AntigravitySettingsError && error.code === "invalid_type"
  );
  assert.throws(
    () => validateAntigravitySettingsUpdate({ defaultMode: "bypass" }),
    error => error instanceof AntigravitySettingsError && error.code === "invalid_defaultMode"
  );
  assert.throws(
    () => validateAntigravitySettingsUpdate({ defaultEffort: "extreme" }),
    error => error instanceof AntigravitySettingsError && error.code === "invalid_defaultEffort"
  );
  assert.throws(
    () => validateAntigravitySettingsUpdate({ defaultModel: "--dangerously-skip-permissions" }),
    error => error instanceof AntigravitySettingsError && error.code === "invalid_model"
  );
});

test("persists explicit admin updates across restart and gates disabled features", async () => {
  await withTempDir(async dir => {
    const filePath = join(dir, "antigravity-settings.json");
    const first = createAntigravitySettingsStore({ filePath });
    await first.update(
      {
        enabled: true,
        features: { health: true, models: true },
        defaultMode: "accept-edits",
        defaultEffort: "medium"
      },
      { admin: true }
    );

    const restarted = createAntigravitySettingsStore({ filePath });
    const loaded = await restarted.load();
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.features.health, true);
    assert.equal(loaded.features.models, true);
    assert.equal(loaded.features.chat, false);
    assert.equal(loaded.defaultMode, "accept-edits");
    assert.equal(loaded.defaultEffort, "medium");

    assert.equal(restarted.isFeatureEnabled("health"), true);
    assert.equal(restarted.isFeatureEnabled("chat"), false);

    assert.doesNotThrow(() => restarted.assertFeatureEnabled("health"));
    assert.throws(
      () => restarted.assertFeatureEnabled("chat"),
      error =>
        error instanceof AntigravitySettingsError &&
        error.status === 403 &&
        error.code === "antigravity_feature_disabled"
    );
  });
});
