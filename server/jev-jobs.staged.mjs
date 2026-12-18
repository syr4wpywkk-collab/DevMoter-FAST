// In-memory, offline-only job registry. No runtime imports, routes or compaction.
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { bindOfflineSnapshot, evaluateBoundSnapshot } from "./jev-snapshot.staged.mjs";

export function createOfflineJobRegistry({clock=()=>performance.now(), ttlMs=60000, capacity=128}={}) {
  if (!Number.isSafeInteger(ttlMs)||ttlMs<1||ttlMs>300000||
      !Number.isSafeInteger(capacity)||capacity<1||capacity>1024||typeof clock!=="function")
    throw new TypeError("Invalid job limits");
  const jobs=new Map();
  let last=-Infinity;
  function now() {
    const t=clock();
    if (!Number.isFinite(t)||t<0||t<last) throw new Error("Invalid monotonic clock");
    last=t;
    return t;
  }
  const denied=()=>({status:"blocked",canCompact:false});
  function sweep(t) {
    // Expired IDs are never accepted again; UUIDs are generated internally.
    for (const [id,j] of jobs) if(t>=j.expiresAt) jobs.delete(id);
  }
  function scope(s) { return JSON.stringify([s.actorId,s.projectId,s.backend,s.sessionId]); }
  function issue(snapshot,policy) {
    const binding=bindOfflineSnapshot(snapshot,policy);
    const t=now(); sweep(t);
    if(binding.status!=="candidate_preview"||jobs.size>=capacity) return denied();
    const jobId=randomUUID();
    const expiresAt=t+ttlMs;
    if(!Number.isFinite(expiresAt)||expiresAt<=t||jobs.has(jobId)) return denied();
    jobs.set(jobId,{binding,scope:scope(snapshot),expiresAt,state:"pending"});
    return {status:"pending",jobId,expiresAt,binding:structuredClone(binding),canCompact:false};
  }
  function complete(jobId,snapshot,policy,envelope) {
    try {
      const t=now(); sweep(t);
      const j=jobs.get(jobId);
      if(!j||j.state!=="pending") return denied();
      // Validate scope before consuming: a different caller cannot burn this job.
      bindOfflineSnapshot(snapshot,policy);
      if(scope(snapshot)!==j.scope) return denied();
      j.state="consumed";
      const result=evaluateBoundSnapshot(j.binding,snapshot,policy,envelope);
      if(now()>=j.expiresAt) return denied();
      return result;
    } catch { return denied(); }
  }
  function cancel(jobId,snapshot,policy) {
    try {
      const t=now(); sweep(t);
      const j=jobs.get(jobId);
      if(!j||j.state!=="pending") return denied();
      bindOfflineSnapshot(snapshot,policy);
      if(scope(snapshot)!==j.scope) return denied();
      j.state="cancelled";
      return {status:"cancelled",canCompact:false};
    } catch { return denied(); }
  }
  return Object.freeze({issue,complete,cancel});
}
