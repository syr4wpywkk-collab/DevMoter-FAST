// Pure offline planning. No imports, I/O, network, credentials, or compaction.
const LIMIT = 4096;
const modes = new Set(["off","shadow","active"]);
const validInt = (n,min,max) => Number.isSafeInteger(n) && n >= min && n <= max;
const idOk = s => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const own = (o,k) => Object.hasOwn(o,k);
function record(o,keys) {
  if (!o || typeof o !== "object" || ![Object.prototype,null].includes(Object.getPrototypeOf(o)) ||
      Reflect.ownKeys(o).some(k => typeof k !== "string" || !keys.includes(k) ||
      !own(Object.getOwnPropertyDescriptor(o,k),"value"))) throw new TypeError("Invalid planner record");
}
export function planOffline({mode="off", segments=[], preserveRecent=6, triggerTokens=4000, minReduction=0.2}={}) {
  if (!modes.has(mode)) throw new TypeError("Invalid mode");
  if (mode === "off") return {status:"disabled", candidates:[], canCompact:false};
  if (!Array.isArray(segments) || segments.length > LIMIT ||
      !validInt(preserveRecent,1,128) || !validInt(triggerTokens,1,1000000) ||
      typeof minReduction !== "number" || !Number.isFinite(minReduction) || minReduction<0 || minReduction>1)
    throw new TypeError("Invalid planner limits");
  const seen = new Set();
  const safe = [];
  let totalTokens = 0;
  for (const segment of segments) {
    record(segment,["id","estimatedTokens","classification"]);
    const {id,estimatedTokens,classification} = segment;
    if (!idOk(id) || seen.has(id) || !validInt(estimatedTokens,0,1000000) ||
        !["protected","eligible","unknown"].includes(classification)) throw new TypeError("Invalid segment");
    seen.add(id);
    totalTokens += estimatedTokens;
    safe.push({id,estimatedTokens,classification});
  }
  const candidates = totalTokens < triggerTokens ? [] :
    safe.slice(0,Math.max(0,safe.length-preserveRecent)).filter(s=>s.classification==="eligible").map(s=>s.id);
  return {status:candidates.length?"candidate_preview":"no_candidates", mode, totalTokens, candidates,
    minReduction, canCompact:false};
}
export function evaluateOffline(plan, scores, segments) {
  if (!plan || plan.status!=="candidate_preview" || !Array.isArray(plan.candidates)) return {status:"blocked",canCompact:false};
  // Recompute from metadata in caller before use; this is never an authorization or mutation decision.
  const ids = new Set(plan.candidates);
  if (ids.size!==plan.candidates.length || ids.size>LIMIT) return {status:"blocked",canCompact:false};
  try { record(scores,[...ids]); } catch { return {status:"blocked",canCompact:false}; }
  if (Object.keys(scores).length!==ids.size || [...ids].some(id=>!own(scores,id)||typeof scores[id]!=="number"||!Number.isFinite(scores[id])||scores[id]<0||scores[id]>1))
    return {status:"blocked",canCompact:false};
  // Scores are informational only. No automatic removal, external send or native compact.
  return {status:"measured", scores:plan.candidates.map(id=>({id,keepProbability:scores[id]})), canCompact:false};
}
