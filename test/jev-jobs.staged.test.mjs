import test from "node:test";
import assert from "node:assert/strict";
import {createOfflineJobRegistry as registry} from "../server/jev-jobs.staged.mjs";
const snapshot=()=>({actorId:"actor",projectId:"p",backend:"codex",sessionId:"s",revision:"r1",
  segments:["a","b"].map(id=>({id,classification:"eligible",estimatedTokens:1000,contentDigest:"a".repeat(64)}))});
const policy=()=>({generation:1,mode:"shadow",preserveRecent:1,triggerTokens:1,minReduction:0.2});
const envelope=j=>({snapshotDigest:j.binding.snapshotDigest,policyDigest:j.binding.policyDigest,scores:{a:0.2}});
const blocked={status:"blocked",canCompact:false};
test("job is one-shot, including after successful evaluation",()=>{
  const r=registry(),s=snapshot(),p=policy(),j=r.issue(s,p);
  assert.equal(j.status,"pending");
  assert.equal(r.complete(j.jobId,s,p,envelope(j)).status,"measured");
  assert.deepEqual(r.complete(j.jobId,s,p,envelope(j)),blocked);
  assert.deepEqual(r.cancel(j.jobId,s,p),blocked);
});
test("exact expiry boundary and clock rollback reject",()=>{
  let t=10;const r=registry({clock:()=>t,ttlMs:5}),s=snapshot(),p=policy(),j=r.issue(s,p);
  t=9;assert.deepEqual(r.complete(j.jobId,s,p,envelope(j)),blocked);
  t=15;assert.deepEqual(r.complete(j.jobId,s,p,envelope(j)),blocked);
  assert.deepEqual(r.complete(j.jobId,s,p,envelope(j)),blocked);
});
test("cross-scope request cannot consume or cancel job",()=>{
  const r=registry(),s=snapshot(),p=policy(),j=r.issue(s,p);
  for(const key of ["actorId","projectId","sessionId","backend"]){
    const other={...s,[key]:key==="backend"?"opencode":"other"};
    assert.deepEqual(r.complete(j.jobId,other,p,envelope(j)),blocked);
    assert.deepEqual(r.cancel(j.jobId,other,p),blocked);
  }
  assert.equal(r.complete(j.jobId,s,p,envelope(j)).status,"measured");
});
test("stale snapshot or malformed score burns same-scope attempt",()=>{
  const r=registry(),s=snapshot(),p=policy();
  for(const kind of ["revision","score","policy"]){
    const j=r.issue(s,p);
    assert.deepEqual(r.complete(j.jobId,kind==="revision"?{...s,revision:"r2"}:s,
      kind==="policy"?{...p,generation:2}:p,kind==="score"?{...envelope(j),scores:{}}:envelope(j)),blocked);
    assert.deepEqual(r.complete(j.jobId,s,p,envelope(j)),blocked);
  }
});
test("cancellation terminal; capacity bounded until expiration",()=>{
  let t=0;const r=registry({clock:()=>t,ttlMs:5,capacity:1}),s=snapshot(),p=policy(),j=r.issue(s,p);
  assert.equal(r.cancel(j.jobId,s,p).status,"cancelled");
  assert.deepEqual(r.complete(j.jobId,s,p,envelope(j)),blocked);
  assert.deepEqual(r.issue(s,p),blocked);
  t=5;const next=r.issue(s,p);assert.equal(next.status,"pending");assert.notEqual(next.jobId,j.jobId);
});
test("returned binding cannot change internal candidate list",()=>{
  const r=registry(),s=snapshot(),p=policy(),j=r.issue(s,p);
  const e=envelope(j);j.binding.candidates[0]="b";
  assert.equal(r.complete(j.jobId,s,p,e).status,"measured");
});
test("disabled mode and unknown job deny, active never compacts",()=>{
  const r=registry(),s=snapshot(),p=policy();
  assert.deepEqual(r.issue(s,{...p,mode:"off"}),blocked);
  assert.deepEqual(r.complete("unknown",s,p,{}),blocked);
  const active={...p,mode:"active"},j=r.issue(s,active);
  assert.equal(r.complete(j.jobId,s,active,envelope(j)).canCompact,false);
});
