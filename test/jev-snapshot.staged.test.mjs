import test from "node:test";
import assert from "node:assert/strict";
import {bindOfflineSnapshot as bind,evaluateBoundSnapshot as evaluate} from "../server/jev-snapshot.staged.mjs";
const seg=(id,classification="eligible")=>({id,classification,estimatedTokens:1000,contentDigest:"a".repeat(64)});
const snapshot=()=>({actorId:"actor",projectId:"p",backend:"codex",sessionId:"s",revision:"r1",segments:[seg("a"),seg("b","protected"),seg("c")]});
const policy=()=>({generation:1,mode:"shadow",preserveRecent:1,triggerTokens:1,minReduction:0.2});
const envelope=b=>({snapshotDigest:b.snapshotDigest,policyDigest:b.policyDigest,scores:{a:0.2}});
const blocked={status:"blocked",canCompact:false};
test("fresh binding measures only eligible older metadata",()=>{
  const s=snapshot(),p=policy(),b=bind(s,p);
  assert.deepEqual(b.candidates,["a"]);
  assert.deepEqual(evaluate(b,s,p,envelope(b)),{status:"measured",scores:[{id:"a",keepProbability:0.2}],canCompact:false});
});
test("scope, revision, bytes, order, and classification changes block",()=>{
  const s=snapshot(),p=policy(),b=bind(s,p);
  for(const mutate of [x=>x.actorId="other",x=>x.projectId="other",x=>x.sessionId="other",x=>x.backend="opencode",x=>x.revision="r2",
    x=>x.segments[0].contentDigest="b".repeat(64),x=>x.segments.reverse(),x=>x.segments[0].classification="protected",
    x=>x.segments[0].estimatedTokens=999]){
    const fresh=snapshot(); mutate(fresh);
    assert.deepEqual(evaluate(b,fresh,p,envelope(b)),blocked);
  }
});
test("policy changes and stale or forged score bindings block",()=>{
  const s=snapshot(),p=policy(),b=bind(s,p);
  for(const changed of [{generation:2},{mode:"active"},{preserveRecent:2},{triggerTokens:2},{minReduction:0.3}]){
    assert.deepEqual(evaluate(b,s,{...p,...changed},envelope(b)),blocked);
  }
  assert.deepEqual(evaluate(b,s,p,{...envelope(b),snapshotDigest:"0".repeat(64)}),blocked);
  assert.deepEqual(evaluate(b,s,p,{...envelope(b),policyDigest:"0".repeat(64)}),blocked);
  assert.deepEqual(evaluate(b,s,p,{...envelope(b),scores:{a:NaN}}),blocked);
});
test("candidate substitution and false authorization claims block",()=>{
  const s=snapshot(),p=policy(),b=bind(s,p);
  for(const forged of [{...b,candidates:["b"]},{...b,candidates:["a","a"]},{...b,canCompact:true},{...b,candidates:["c"]}]){
    assert.deepEqual(evaluate(forged,s,p,envelope(b)),blocked);
  }
});
test("metadata must be dense, exact, accessor-free and duplicate-free",()=>{
  const p=policy();
  for(const mutate of [x=>x.segments[0].text="not metadata",x=>x.segments[0].contentDigest="bad",
    x=>x.segments[1].id="a",x=>x.segments=Array(3),x=>Object.defineProperty(x,"revision",{get(){throw Error("getter");}})]){
    const s=snapshot();mutate(s);assert.throws(()=>bind(s,p),TypeError);
  }
});
test("disabled and active modes never authorize compaction",()=>{
  const s=snapshot(),p=policy();
  const off=bind(s,{...p,mode:"off"});
  assert.equal(off.status,"disabled");
  assert.deepEqual(evaluate(off,s,{...p,mode:"off"},envelope(off)),blocked);
  const active={...p,mode:"active"},b=bind(s,active);
  assert.equal(evaluate(b,s,active,envelope(b)).canCompact,false);
});
