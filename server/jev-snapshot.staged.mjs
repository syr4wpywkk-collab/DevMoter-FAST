// Staged offline snapshot binding; not an authorization or execution capability.
import { createHash } from "node:crypto";
import { planOffline, evaluateOffline } from "./jev-offline.staged.mjs";

const id = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const hex = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const blocked = () => ({status:"blocked",canCompact:false});
function exact(o, keys) {
  if (!o || typeof o !== "object" || ![Object.prototype,null].includes(Object.getPrototypeOf(o)) ||
      Reflect.ownKeys(o).length !== keys.length ||
      !keys.every(k => {
        const d = Object.getOwnPropertyDescriptor(o,k);
        return d?.enumerable && Object.hasOwn(d,"value");
      })) throw new TypeError("Invalid snapshot record");
}
function dense(a, limit) {
  if (!Array.isArray(a) || a.length > limit || Reflect.ownKeys(a).length !== a.length+1)
    throw new TypeError("Invalid snapshot array");
  return Array.from({length:a.length},(_,i)=>{
    const d=Object.getOwnPropertyDescriptor(a,String(i));
    if (!d?.enumerable || !Object.hasOwn(d,"value")) throw new TypeError("Invalid snapshot array entry");
    return d.value;
  });
}
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function bindOfflineSnapshot(snapshot, policy) {
  exact(snapshot,["actorId","projectId","backend","sessionId","revision","segments"]);
  const {actorId,projectId,backend,sessionId,revision}=snapshot;
  if (![actorId,projectId,sessionId,revision].every(id) || !["codex","opencode"].includes(backend))
    throw new TypeError("Invalid snapshot scope");
  exact(policy,["generation","mode","preserveRecent","triggerTokens","minReduction"]);
  const {generation,mode,preserveRecent,triggerTokens,minReduction}=policy;
  if (!Number.isSafeInteger(generation) || generation<0 ||
      !["off","shadow","active"].includes(mode) ||
      !Number.isSafeInteger(preserveRecent) || preserveRecent<1 || preserveRecent>128 ||
      !Number.isSafeInteger(triggerTokens) || triggerTokens<1 || triggerTokens>1000000 ||
      typeof minReduction!=="number" || !Number.isFinite(minReduction) || minReduction<0 || minReduction>1)
    throw new TypeError("Invalid policy");
  const segments=dense(snapshot.segments,4096).map(s=>{
    exact(s,["id","estimatedTokens","classification","contentDigest"]);
    if (!id(s.id) || !hex(s.contentDigest) || !Number.isSafeInteger(s.estimatedTokens) ||
        s.estimatedTokens<0 || s.estimatedTokens>1000000 ||
        !["eligible","protected","unknown"].includes(s.classification)) throw new TypeError("Invalid segment metadata");
    return {id:s.id,estimatedTokens:s.estimatedTokens,classification:s.classification,contentDigest:s.contentDigest};
  });
  if (new Set(segments.map(s=>s.id)).size!==segments.length) throw new TypeError("Duplicate segment ID");
  const snapshotDigest=digest(["jev-snapshot-v1",actorId,projectId,backend,sessionId,revision,
    segments.map(s=>[s.id,s.estimatedTokens,s.classification,s.contentDigest])]);
  const policyDigest=digest(["jev-policy-v1",generation,mode,preserveRecent,triggerTokens,minReduction]);
  const plan=planOffline({mode,preserveRecent,triggerTokens,minReduction,
    segments:segments.map(({id,estimatedTokens,classification})=>({id,estimatedTokens,classification}))});
  return {snapshotDigest,policyDigest,status:plan.status,candidates:plan.candidates,canCompact:false};
}

// The caller must supply a fresh, independently authorized snapshot and policy.
// A digest detects mismatch; it neither authenticates metadata nor proves score provenance.
export function evaluateBoundSnapshot(binding, currentSnapshot, currentPolicy, scoreEnvelope) {
  try {
    exact(binding,["snapshotDigest","policyDigest","status","candidates","canCompact"]);
    exact(scoreEnvelope,["snapshotDigest","policyDigest","scores"]);
    const current=bindOfflineSnapshot(currentSnapshot,currentPolicy);
    const candidates=dense(binding.candidates,4096);
    if (current.status!=="candidate_preview" || binding.status!==current.status ||
        binding.canCompact!==false || binding.snapshotDigest!==current.snapshotDigest ||
        binding.policyDigest!==current.policyDigest ||
        scoreEnvelope.snapshotDigest!==current.snapshotDigest ||
        scoreEnvelope.policyDigest!==current.policyDigest ||
        candidates.length!==current.candidates.length ||
        candidates.some((v,i)=>v!==current.candidates[i])) return blocked();
    return evaluateOffline({status:current.status,candidates:current.candidates},scoreEnvelope.scores);
  } catch { return blocked(); }
}
