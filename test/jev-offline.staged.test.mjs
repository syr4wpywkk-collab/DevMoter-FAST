import test from "node:test";
import assert from "node:assert/strict";
import {planOffline,evaluateOffline} from "../server/jev-offline.staged.mjs";
const segments=[
  {id:"a",estimatedTokens:1000,classification:"protected"},
  {id:"b",estimatedTokens:2000,classification:"eligible"},
  {id:"c",estimatedTokens:3000,classification:"unknown"},
  {id:"d",estimatedTokens:1000,classification:"eligible"}
];
const plan=()=>planOffline({mode:"active",segments,preserveRecent:1,triggerTokens:1});
test("off has no candidates",()=>assert.deepEqual(planOffline(),{status:"disabled",candidates:[],canCompact:false}));
test("protected, unknown and recent segments excluded even in active mode",()=>{
  assert.deepEqual(plan().candidates,["b"]);
  assert.equal(plan().canCompact,false);
});
test("below threshold no candidates",()=>assert.equal(planOffline({mode:"shadow",segments,triggerTokens:10000}).status,"no_candidates"));
test("rejects duplicate IDs, free text and invalid estimates",()=>{
  for(const bad of [[segments[0],segments[0]],[{...segments[0],text:"not metadata"}],[{...segments[0],estimatedTokens:NaN}]])
    assert.throws(()=>planOffline({mode:"shadow",segments:bad}),TypeError);
});
test("missing, extra, nonfinite and invalid scores block",()=>{
  for(const scores of [{},{b:0.2,c:0.3},{b:NaN},{b:2},{b:"0.2"}])
    assert.deepEqual(evaluateOffline(plan(),scores),{status:"blocked",canCompact:false});
});
test("valid scores are informational only",()=>{
  assert.deepEqual(evaluateOffline(plan(),{b:0.2}),{status:"measured",scores:[{id:"b",keepProbability:0.2}],canCompact:false});
});
