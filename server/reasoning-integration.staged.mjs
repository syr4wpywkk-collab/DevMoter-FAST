// Offline integration preparation only. No provider requests or live wiring.
import { normalizeStagedCapabilities, stagedCapabilityFor } from "./reasoning-capabilities.staged.mjs";

// A verified adapter registry must be supplied by trusted server code, never by
// request bodies or provider metadata. This helper deliberately emits a plan,
// not arbitrary upstream request fields.
export function prepareStagedReasoning({ models, capabilities, model, required, verifiedAdapter = null } = {}) {
  const blocked = reason => ({status:"blocked",reason,canSend:false});
  try {
    if (typeof required !== "boolean") return blocked("invalid_requirement");
    if (!Array.isArray(models) || !models.includes(model)) return blocked("unknown_model");
    if (!required) return {status:"unchanged",canSend:false};
    const normalized = normalizeStagedCapabilities(capabilities,models);
    const capability = stagedCapabilityFor(normalized,model)?.reasoning;
    if (capability?.supported !== true) return blocked("unsupported_or_unknown");
    if (!verifiedAdapter || typeof verifiedAdapter !== "object" ||
        ![Object.prototype,null].includes(Object.getPrototypeOf(verifiedAdapter))) return blocked("unverified_adapter");
    const keys = ["model","mode","protocol","efforts"];
    if (Reflect.ownKeys(verifiedAdapter).length !== keys.length ||
        !keys.every(k => {
          const d = Object.getOwnPropertyDescriptor(verifiedAdapter,k);
          return d?.enumerable && Object.hasOwn(d,"value");
        })) return blocked("invalid_adapter");
    const {mode,protocol,efforts}=verifiedAdapter;
    if (verifiedAdapter.model!==model || mode!==capability.mode ||
        !["openai-compatible","anthropic"].includes(protocol) ||
        !Array.isArray(efforts) || efforts.length>3 ||
        efforts.some(x=>!["low","medium","high"].includes(x))) return blocked("adapter_mismatch");
    if (mode==="always") {
      if(efforts.length!==0) return blocked("adapter_mismatch");
      return {status:"prepared",strategy:"native_always",canSend:false};
    }
    const effort=capability.effort ?? "high";
    if (!efforts.includes(effort)) return blocked("unsupported_effort");
    return {status:"prepared",strategy:"explicit_effort",protocol,effort,canSend:false};
  } catch {
    return blocked("invalid_capability");
  }
}
