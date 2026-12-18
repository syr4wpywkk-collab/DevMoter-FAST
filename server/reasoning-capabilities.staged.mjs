// Staged validation only. Not imported by the active Multi API implementation.
const plain = v => v !== null && typeof v === "object" &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const own = (o,k) => plain(o) && Object.hasOwn(o,k);
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const efforts = new Set(["low","medium","high"]);
function exact(o, keys) {
  if (!plain(o) || Reflect.ownKeys(o).some(k => typeof k !== "string" || !keys.includes(k) ||
      !Object.getOwnPropertyDescriptor(o,k)?.enumerable || !Object.hasOwn(Object.getOwnPropertyDescriptor(o,k),"value")))
    throw new TypeError("Invalid reasoning capability shape");
}
export function normalizeStagedCapabilities(value, models) {
  if (!Array.isArray(models) || models.length > 256 || models.some(m => typeof m !== "string" || !m || m.length > 256 || forbidden.has(m)))
    throw new TypeError("Invalid configured models");
  if (value == null) return Object.create(null);
  if (!plain(value) || Reflect.ownKeys(value).length > 256) throw new TypeError("Invalid capability map");
  exact(value, models);
  const result = Object.create(null);
  for (const [model, entry] of Object.entries(value)) {
    exact(entry, ["reasoning"]);
    if (!own(entry,"reasoning")) throw new TypeError("Missing reasoning");
    const v = entry.reasoning;
    exact(v, ["supported","mode","effort"]);
    if (!own(v,"supported") || typeof v.supported !== "boolean") throw new TypeError("Invalid supported");
    const mode = own(v,"mode") ? v.mode : "always";
    if (!["always","switchable"].includes(mode)) throw new TypeError("Invalid mode");
    if (own(v,"effort") && (!v.supported || mode !== "switchable" || !efforts.has(v.effort))) throw new TypeError("Invalid effort");
    result[model] = { reasoning: { supported:v.supported, mode, ...(own(v,"effort") ? {effort:v.effort} : {}) } };
  }
  return result;
}
// No arbitrary request object, inherited lookup, protocol guess, or implicit network call.
export function stagedCapabilityFor(capabilities, model) {
  if (typeof model !== "string" || forbidden.has(model) || !own(capabilities,model)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(capabilities, model);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null;
  return descriptor.value;
}
