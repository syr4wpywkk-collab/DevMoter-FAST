import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyModelPricing } from "../src/model-pricing.mjs";
import { buildOpenCodeProviderCatalog, openCodeModelChoice } from "../src/opencode-provider-catalog.mjs";
import {
  createOpenCodeFreeOnlyGuard,
  OpenCodeFreeOnlyError,
  parseFreeOnlyEnv
} from "../server/opencode-free-only.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function freePort() {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForReady(child, timeoutMs = 30000) {
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not become ready: ${output}`)), timeoutMs);
    const onData = chunk => {
      output += chunk.toString();
      if (output.includes("DevMoter FAST:")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", chunk => { output += chunk.toString(); });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`server exited early with code ${code}: ${output}`));
    });
  });
}

function sampleCatalog() {
  return buildOpenCodeProviderCatalog({
    generation: "v2",
    version: "2.0.9",
    providers: [
      { id: "zen", name: "OpenCode Zen" },
      { id: "pro", name: "Paid Provider" }
    ],
    models: [
      {
        id: "free-alpha",
        providerID: "zen",
        name: "Free Alpha",
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
        enabled: true
      },
      {
        id: "free-backup",
        providerID: "zen",
        name: "Free Backup",
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
        enabled: true
      },
      {
        id: "free-disabled",
        providerID: "zen",
        name: "Free Disabled",
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
        enabled: false
      },
      {
        id: "cache-paid",
        providerID: "zen",
        name: "Cache Paid",
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0.5 } }],
        enabled: true
      },
      {
        id: "tiered-paid",
        providerID: "zen",
        name: "Tiered Paid",
        cost: [
          { input: 0, output: 0, cache: { read: 0, write: 0 } },
          { tier: { type: "context", size: 100000 }, input: 0.5, output: 2.0 }
        ],
        enabled: true
      },
      {
        id: "unknown-cost",
        providerID: "zen",
        name: "Unknown Cost",
        cost: null,
        enabled: true
      },
      {
        id: "paid-flagship",
        providerID: "pro",
        name: "Paid Flagship",
        cost: [{ input: 3, output: 15 }],
        enabled: true
      }
    ],
    integrations: [],
    defaultModel: { providerID: "pro", id: "paid-flagship" }
  });
}

test("classifyModelPricing explicitly separates free, paid (including cache/tiers), and unknown", () => {
  assert.equal(classifyModelPricing({ input: 0, output: 0 }), "free");
  assert.equal(classifyModelPricing([{ input: 0, output: 0, cache: { read: 0, write: 0 } }]), "free");

  assert.equal(classifyModelPricing({ input: 0.1, output: 0 }), "paid");
  assert.equal(classifyModelPricing({ input: 0, output: 0, cache_write: 0.25 }), "paid");
  assert.equal(classifyModelPricing({ input: 0, output: 0, cache: { read: 0.1, write: 0 } }), "paid");
  assert.equal(classifyModelPricing([
    { input: 0, output: 0 },
    { tier: { type: "context", size: 100000 }, input: 0.5, output: 2 }
  ]), "paid");

  for (const unknown of [null, undefined, {}, [], { input: 0 }, { input: "0", output: "0" }, [{ input: 0, output: 0 }, {}]]) {
    assert.equal(classifyModelPricing(unknown), "unknown");
  }
});

test("provider catalog exposes explicit pricingTier and never marks paid-cache/tiered/unknown models free", () => {
  const catalog = sampleCatalog();
  const zen = catalog.all.find(provider => provider.id === "zen");
  const pro = catalog.all.find(provider => provider.id === "pro");

  assert.equal(zen.models["free-alpha"].pricingTier, "free");
  assert.equal(zen.models["free-alpha"].free, true);
  assert.equal(openCodeModelChoice(zen.models["free-alpha"]).pricingTier, "free");

  assert.equal(zen.models["cache-paid"].pricingTier, "paid");
  assert.equal(zen.models["cache-paid"].free, false);
  assert.equal(openCodeModelChoice(zen.models["cache-paid"]).free, false);

  assert.equal(zen.models["tiered-paid"].pricingTier, "paid");
  assert.equal(zen.models["tiered-paid"].free, false);

  assert.equal(zen.models["unknown-cost"].pricingTier, "unknown");
  assert.equal(zen.models["unknown-cost"].free, false);

  assert.equal(pro.models["paid-flagship"].pricingTier, "paid");
  assert.equal(pro.models["paid-flagship"].free, false);
});

test("createOpenCodeFreeOnlyGuard enforces fail-closed rules for paid, unknown, omitted, and fallback models", async () => {
  assert.equal(parseFreeOnlyEnv({ DEVMOTER_OPENCODE_FREE_ONLY: "1" }), true);
  assert.equal(parseFreeOnlyEnv({ DEVMOTER_OPENCODE_FREE_ONLY: "true" }), true);
  assert.equal(parseFreeOnlyEnv({ DEVMOTER_OPENCODE_FREE_ONLY: "0" }), false);
  assert.equal(parseFreeOnlyEnv({}), false);

  let invalidated = 0;
  const catalog = sampleCatalog();
  const guard = createOpenCodeFreeOnlyGuard({
    enabled: true,
    loadCatalog: async () => catalog,
    invalidateCatalog: () => { invalidated += 1; },
    resolveSession: async id => (id === "ses_free" ? { id, model: { providerID: "zen", id: "free-alpha" } } : { id, model: null })
  });

  // Free model succeeds even if client tries to opt out.
  const ok = await guard.assertRequestAllowed({
    req: { headers: { "x-pocket-free-only": "0" } },
    body: { freeOnly: false, model: { providerID: "zen", modelID: "free-alpha" } },
    routeKind: "prompt"
  });
  assert.deepEqual(ok, { active: true, model: { providerID: "zen", modelID: "free-alpha" }, pricingTier: "free" });

  // Paid, cache-paid, tiered-paid, unknown-cost, unlisted, unavailable, and omitted models are rejected.
  await assert.rejects(
    () => guard.assertRequestAllowed({ body: { model: { providerID: "pro", id: "paid-flagship" } }, routeKind: "prompt" }),
    error => error instanceof OpenCodeFreeOnlyError && error.status === 403 && error.code === "FREE_ONLY_MODEL_PAID" && error.pricingTier === "paid"
  );
  await assert.rejects(
    () => guard.assertRequestAllowed({ body: { model: { providerID: "zen", id: "cache-paid" } }, routeKind: "prompt" }),
    error => error instanceof OpenCodeFreeOnlyError && error.code === "FREE_ONLY_MODEL_PAID"
  );
  await assert.rejects(
    () => guard.assertRequestAllowed({ body: { model: { providerID: "zen", id: "tiered-paid" } }, routeKind: "prompt" }),
    error => error instanceof OpenCodeFreeOnlyError && error.code === "FREE_ONLY_MODEL_PAID"
  );
  await assert.rejects(
    () => guard.assertRequestAllowed({ body: { model: { providerID: "zen", id: "unknown-cost" } }, routeKind: "prompt" }),
    error => error instanceof OpenCodeFreeOnlyError && error.code === "FREE_ONLY_MODEL_UNKNOWN" && error.pricingTier === "unknown"
  );
  await assert.rejects(
    () => guard.assertRequestAllowed({ body: { model: { providerID: "zen", id: "nonexistent" } }, routeKind: "prompt" }),
    error => error instanceof OpenCodeFreeOnlyError && error.code === "FREE_ONLY_MODEL_UNKNOWN"
  );
  await assert.rejects(
    () => guard.assertRequestAllowed({ body: { model: { providerID: "zen", id: "free-disabled" } }, routeKind: "prompt" }),
    error => error instanceof OpenCodeFreeOnlyError && error.code === "FREE_ONLY_MODEL_UNAVAILABLE"
  );
  await assert.rejects(
    () => guard.assertRequestAllowed({ body: {}, routeKind: "session_create" }),
    error => error instanceof OpenCodeFreeOnlyError && error.code === "FREE_ONLY_MODEL_REQUIRED"
  );
  await assert.rejects(
    () => guard.assertRequestAllowed({ body: {}, sessionId: "ses_nomodel", routeKind: "prompt" }),
    error => error instanceof OpenCodeFreeOnlyError && error.code === "FREE_ONLY_MODEL_REQUIRED"
  );

  // Prompt without explicit model uses verified free session model.
  const inherited = await guard.assertRequestAllowed({ body: {}, sessionId: "ses_free", routeKind: "prompt" });
  assert.deepEqual(inherited.model, { providerID: "zen", modelID: "free-alpha" });

  // Paid / automatic fallback requests are rejected; strictly-free fallbacks are allowed.
  for (const body of [
    { model: { providerID: "zen", id: "free-alpha" }, allowPaidFallback: true },
    { model: { providerID: "zen", id: "free-alpha" }, allow_fallbacks: true },
    { model: { providerID: "zen", id: "free-alpha" }, provider: { allow_fallbacks: true } },
    { model: { providerID: "zen", id: "free-alpha" }, route: "fallback" },
    { model: { providerID: "zen", id: "free-alpha" }, fallbackModel: "pro/paid-flagship" },
    { model: { providerID: "zen", id: "free-alpha" }, fallbacks: ["zen/free-backup", "zen/unknown-cost"] },
    { model: { providerID: "zen", id: "free-alpha" }, models: ["pro/paid-flagship"] }
  ]) {
    await assert.rejects(
      () => guard.assertRequestAllowed({ body, routeKind: "prompt" }),
      error => error instanceof OpenCodeFreeOnlyError && error.status === 403 && error.code === "FREE_ONLY_FALLBACK_FORBIDDEN"
    );
  }
  const freeFallback = await guard.assertRequestAllowed({
    body: { model: { providerID: "zen", id: "free-alpha" }, fallbacks: ["zen/free-backup"] },
    routeKind: "prompt"
  });
  assert.equal(freeFallback.pricingTier, "free");

  // Catalog outage fails closed (503).
  const offlineGuard = createOpenCodeFreeOnlyGuard({
    enabled: true,
    loadCatalog: async () => { throw new Error("catalog down"); }
  });
  await assert.rejects(
    () => offlineGuard.assertRequestAllowed({ body: { model: { providerID: "zen", id: "free-alpha" } }, routeKind: "prompt" }),
    error => error instanceof OpenCodeFreeOnlyError && error.status === 503 && error.code === "FREE_ONLY_CATALOG_UNAVAILABLE"
  );

  // Quota exhaustion invalidates catalog cache and disables paid fallback.
  const quotaResult = guard.handleUpstreamError(Object.assign(new Error("Free tier quota exhausted"), { status: 429 }), 429);
  assert.deepEqual(quotaResult, { quotaExhausted: true, freeOnlyNoFallback: true, code: "FREE_QUOTA_EXHAUSTED", status: 429 });
  assert.equal(invalidated, 1);
});

test("HTTP integration: DEVMOTER_OPENCODE_FREE_ONLY=1 blocks paid/unknown/fallback and never bills on free quota exhaustion", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "devmoter-free-only-56-"));
  const upstreamPort = await freePort();
  const appPort = await freePort();
  const auth = "Basic " + Buffer.from("devmoter:test-password-123456").toString("base64");

  let freeAlphaExhausted = false;
  let freeAlphaNowPaid = false;
  const upstreamCalls = [];
  const sessions = new Map();

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    const path = (req.url || "/").split("?", 1)[0];
    upstreamCalls.push({ method: req.method, path, body });

    const reply = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (req.method === "GET" && path === "/api/location") return reply(200, { directory: tmp });
    if (req.method === "GET" && path === "/api/info") return reply(200, { version: "2.0.9" });
    if (req.method === "GET" && path === "/api/provider") {
      return reply(200, { data: [{ id: "zen", name: "OpenCode Zen" }, { id: "pro", name: "Paid Provider" }] });
    }
    if (req.method === "GET" && path === "/api/integration") return reply(200, { data: [] });
    if (req.method === "GET" && path === "/api/model/default") return reply(200, { data: { providerID: "pro", id: "paid-flagship" } });
    if (req.method === "GET" && path === "/api/model") {
      return reply(200, {
        data: [
          {
            id: "free-alpha",
            providerID: "zen",
            name: "Free Alpha",
            cost: freeAlphaNowPaid
              ? [{ input: 1.5, output: 3.0 }]
              : [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
            enabled: true
          },
          {
            id: "unknown-cost",
            providerID: "zen",
            name: "Unknown Cost",
            cost: null,
            enabled: true
          },
          {
            id: "paid-flagship",
            providerID: "pro",
            name: "Paid Flagship",
            cost: [{ input: 3, output: 15 }],
            enabled: true
          }
        ]
      });
    }
    if (req.method === "POST" && path === "/api/session") {
      const id = "ses_free_1";
      const created = { id, agent: body?.agent || "build", model: body?.model || null };
      sessions.set(id, created);
      return reply(200, { data: created });
    }
    if (req.method === "GET" && path.startsWith("/api/session/")) {
      const id = path.split("/")[3];
      const existing = sessions.get(id);
      if (!existing) return reply(404, { error: "not found" });
      return reply(200, { data: existing });
    }
    if (req.method === "POST" && /^\/api\/session\/[^/]+\/model$/.test(path)) {
      const id = path.split("/")[3];
      const existing = sessions.get(id);
      if (!existing) return reply(404, { error: "not found" });
      existing.model = body?.model || null;
      return reply(200, { data: existing });
    }
    if (req.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(path)) {
      if (freeAlphaExhausted) {
        freeAlphaNowPaid = true;
        return reply(429, { error: { message: "Free tier quota exhausted" } });
      }
      return reply(200, { data: { ok: true } });
    }
    return reply(404, { error: "not found" });
  });

  upstream.listen(upstreamPort, "127.0.0.1");
  await once(upstream, "listening");

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: tmp,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(appPort),
      OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
      OPENCODE_DIRECTORY: tmp,
      DEVMOTER_AUTH_USERNAME: "devmoter",
      DEVMOTER_AUTH_PASSWORD: "test-password-123456",
      DEVMOTER_OPENCODE_FREE_ONLY: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await waitForReady(child);
    const origin = `http://127.0.0.1:${appPort}`;
    let opCounter = 0;
    const api = async (path, init = {}) => {
      const method = String(init.method || "GET").toUpperCase();
      opCounter += 1;
      const response = await fetch(origin + path, {
        ...init,
        headers: {
          authorization: auth,
          origin,
          ...(method !== "GET" && method !== "HEAD" ? { "x-pocket-operation-id": `op-free-only-${opCounter}` } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers || {})
        }
      });
      return { status: response.status, json: await response.json() };
    };

    // 1. Provider catalog exposes freeOnly=true and explicit pricingTier values.
    const providersRes = await api("/api/opencode/pocket/providers");
    assert.equal(providersRes.status, 200);
    assert.equal(providersRes.json.freeOnly, true);
    const zen = providersRes.json.all.find(p => p.id === "zen");
    const pro = providersRes.json.all.find(p => p.id === "pro");
    assert.equal(zen.models["free-alpha"].pricingTier, "free");
    assert.equal(zen.models["unknown-cost"].pricingTier, "unknown");
    assert.equal(pro.models["paid-flagship"].pricingTier, "paid");

    // 2. Reject paid, unknown, omitted, and paid-fallback session creations before contacting upstream.
    const beforeCreateCount = upstreamCalls.filter(c => c.path === "/api/session").length;
    for (const [body, expectedCode] of [
      [{ model: { providerID: "pro", id: "paid-flagship" } }, "FREE_ONLY_MODEL_PAID"],
      [{ model: { providerID: "zen", id: "unknown-cost" } }, "FREE_ONLY_MODEL_UNKNOWN"],
      [{}, "FREE_ONLY_MODEL_REQUIRED"],
      [{ model: { providerID: "zen", id: "free-alpha" }, allowPaidFallback: true }, "FREE_ONLY_FALLBACK_FORBIDDEN"],
      [{ model: { providerID: "zen", id: "free-alpha" }, fallbackModel: "pro/paid-flagship" }, "FREE_ONLY_FALLBACK_FORBIDDEN"]
    ]) {
      const rejected = await api("/api/opencode/session", { method: "POST", body: JSON.stringify(body) });
      assert.equal(rejected.status, 403);
      assert.equal(rejected.json.code, expectedCode);
    }
    assert.equal(upstreamCalls.filter(c => c.path === "/api/session").length, beforeCreateCount);

    // 3. Free model session creation succeeds (even if client passes freeOnly: false).
    const created = await api("/api/opencode/session", {
      method: "POST",
      body: JSON.stringify({ freeOnly: false, model: { providerID: "zen", id: "free-alpha" } })
    });
    assert.equal(created.status, 200);
    const sessionId = created.json.data.id;

    // 4. Reject paid/unknown model switch; allow free model switch.
    const switchPaid = await api(`/api/opencode/session/${sessionId}/model`, {
      method: "POST",
      body: JSON.stringify({ model: { providerID: "pro", id: "paid-flagship" } })
    });
    assert.equal(switchPaid.status, 403);
    assert.equal(switchPaid.json.code, "FREE_ONLY_MODEL_PAID");

    const switchUnknown = await api(`/api/opencode/session/${sessionId}/model`, {
      method: "POST",
      body: JSON.stringify({ model: { providerID: "zen", id: "unknown-cost" } })
    });
    assert.equal(switchUnknown.status, 403);
    assert.equal(switchUnknown.json.code, "FREE_ONLY_MODEL_UNKNOWN");

    // 5. Reject paid/unknown/fallback prompts; allow verified free prompt.
    const promptPaid = await api(`/api/opencode/session/${sessionId}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", model: { providerID: "pro", modelID: "paid-flagship" } })
    });
    assert.equal(promptPaid.status, 403);
    assert.equal(promptPaid.json.code, "FREE_ONLY_MODEL_PAID");

    const promptFallback = await api(`/api/opencode/session/${sessionId}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", model: { providerID: "zen", modelID: "free-alpha" }, fallbackModel: "pro/paid-flagship" })
    });
    assert.equal(promptFallback.status, 403);
    assert.equal(promptFallback.json.code, "FREE_ONLY_FALLBACK_FORBIDDEN");

    const promptFree = await api(`/api/opencode/session/${sessionId}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "hello free", model: { providerID: "zen", modelID: "free-alpha" } })
    });
    assert.equal(promptFree.status, 200);
    assert.equal(promptFree.json.ok, true);

    // 6. Free quota exhaustion: returns 429 FREE_QUOTA_EXHAUSTED with no paid fallback,
    // invalidates catalog cache, and blocks subsequent call once model becomes paid.
    freeAlphaExhausted = true;
    const exhausted = await api(`/api/opencode/session/${sessionId}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "trigger quota", model: { providerID: "zen", modelID: "free-alpha" } })
    });
    assert.equal(exhausted.status, 429);
    assert.equal(exhausted.json.code, "FREE_QUOTA_EXHAUSTED");
    assert.equal(exhausted.json.freeOnlyNoFallback, true);

    // Verify zero paid-model requests ever reached upstream.
    const paidModelCalls = upstreamCalls.filter(
      call => call.body?.model?.providerID === "pro" || call.body?.model?.id === "paid-flagship"
    );
    assert.equal(paidModelCalls.length, 0);

    // Next prompt re-fetches catalog (invalidated on quota error) and blocks now-paid model before upstream.
    const promptCallsBeforeRetry = upstreamCalls.filter(c => c.path.endsWith("/prompt")).length;
    const afterQuota = await api(`/api/opencode/session/${sessionId}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "after quota", model: { providerID: "zen", modelID: "free-alpha" } })
    });
    assert.equal(afterQuota.status, 403);
    assert.equal(afterQuota.json.code, "FREE_ONLY_MODEL_PAID");
    assert.equal(upstreamCalls.filter(c => c.path.endsWith("/prompt")).length, promptCallsBeforeRetry);
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit").catch(() => {});
    upstream.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
