import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createOpenCodeFreeOnlyGuard } from "../server/opencode-free-only.mjs";

const root = path.resolve(import.meta.dirname, "..");

test("issue #1005: server prompt route returns confirmed model and freeOnly status", () => {
  const serverSource = fs.readFileSync(path.join(root, "server.mjs"), "utf8");
  assert.match(
    serverSource,
    /const confirmedModel = freeGuard\.active && freeGuard\.model \? freeGuard\.model : \(prompt\.model \|\| null\);/
  );
  assert.match(
    serverSource,
    /json\(res, 200, \{\s*ok: true,\s*\.\.\.\(confirmedModel \? \{ model: confirmedModel \} : \{\}\),\s*\.\.\.\(freeGuard\.active \? \{ freeOnly: true \} : \{\}\)\s*\}\);/
  );
});

test("issue #1005: client sendMessageUnlocked sends selected or session-confirmed model and reconciles response", () => {
  const opencodeSource = fs.readFileSync(path.join(root, "src/opencode.ts"), "utf8");
  assert.match(opencodeSource, /const modelToSend = selectedModel \|\| confirmedSessionModel;/);
  assert.match(opencodeSource, /\.\.\.\(modelToSend \? \{ model: modelToSend \} : \{\}\)/);
  assert.match(opencodeSource, /const serverModel = response\?\.model;/);
  assert.match(opencodeSource, /selectedModel = reconciled;/);
  assert.match(opencodeSource, /activeSession\.model = reconciled;/);
  assert.match(opencodeSource, /updateContextUI\(\);/);
});

test("issue #1005: free-only guard re-validates prompt model on send and rejects paid models", async () => {
  const guard = createOpenCodeFreeOnlyGuard({
    enabled: true,
    loadCatalog: async () => ({
      all: [
        {
          id: "openrouter",
          models: {
            "free-model": { id: "free-model", cost: { input: 0, output: 0 } },
            "paid-model": { id: "paid-model", cost: { input: 1, output: 2 } }
          }
        }
      ]
    })
  });

  const allowed = await guard.assertRequestAllowed({
    routeKind: "prompt",
    explicitModel: { providerID: "openrouter", modelID: "free-model" }
  });
  assert.equal(allowed.active, true);
  assert.deepEqual(allowed.model, { providerID: "openrouter", modelID: "free-model" });
  assert.equal(allowed.pricingTier, "free");

  await assert.rejects(
    () => guard.assertRequestAllowed({
      routeKind: "prompt",
      explicitModel: { providerID: "openrouter", modelID: "paid-model" }
    }),
    (err) => err?.code === "FREE_ONLY_MODEL_PAID"
  );
});
