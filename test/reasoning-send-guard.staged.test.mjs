import test from "node:test";
import assert from "node:assert/strict";
import {createStagedReasoningGuard as guard} from "../server/reasoning-send-guard.staged.mjs";
import {createReasoningGenerationController} from "../server/reasoning-generation.staged.mjs";
import {runMultiApiChat} from "../server/multi-api.mjs";
const provider={id:"p",name:"fixture",presetId:"openai",protocol:"openai-compatible",baseUrl:"https://example.test/v1",apiKey:"fixture-not-real",models:["m"]};
const payload={providerId:"p",model:"m",reasoning:"high",messages:[{role:"user",content:"fixture"}]};
// Mock controller only: positive guard contract, not proof of a valid signature.
function fixture(){
 let active=true;const bindings=[];
 return {bindings,revoke(){active=false;},controller:{view(){return {generation:1,resolve(binding){bindings.push(binding);return active?{model:"m",protocol:"openai-compatible",mode:"switchable",efforts:["high"]}:null;}};}}};
}
function fakeFetch(){
 let calls=[];return {calls,fetch:async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return new Response(JSON.stringify({choices:[{message:{content:"ok"}}]}),{status:200});}};
}
test("guard binds provider, model, destination, protocol and generation",()=>{
 const f=fixture();assert.equal(guard(f.controller).assert(provider,"m","high"),true);
 assert.deepEqual(f.bindings,[{providerId:"p",model:"m",protocol:"openai-compatible",baseUrl:"https://example.test/v1",generation:1}]);
});
test("guard rejects unapproved effort, unsupported encoding and revoked registry",()=>{
 const f=fixture(),g=guard(f.controller);
 for(const mode of ["none","auto","low"])assert.throws(()=>g.assert(provider,"m",mode));
 assert.throws(()=>g.assert({...provider,presetId:"custom"},"m","high"));
 f.revoke();assert.throws(()=>g.assert(provider,"m","high"));
});
test("real empty signed controller denies without key enrollment",()=>{
 const c=createReasoningGenerationController();assert.equal(c.install({generation:1}),true);
 assert.throws(()=>guard(c).assert(provider,"m","high"));
});
test("default disabled preserves legacy dispatch even with supplied guard",async()=>{
 const f=fakeFetch();await runMultiApiChat([provider],payload,f.fetch,{stagedReasoningGuard:{assert(){throw Error("must not execute");}}});
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].body.reasoning_effort,"high");
});
test("candidate enabled without guard or with false guard never fetches",async()=>{
 const f=fakeFetch();
 for(const g of [null,{assert:()=>false}])await assert.rejects(runMultiApiChat([provider],payload,f.fetch,{stagedReasoningEnabled:true,stagedReasoningGuard:g}),/Unverified reasoning adapter/);
 assert.equal(f.calls.length,0);
});
test("candidate checks twice and rejects revocation before send",async()=>{
 const f=fakeFetch();let checks=0;
 await assert.rejects(runMultiApiChat([provider],payload,f.fetch,{stagedReasoningEnabled:true,stagedReasoningGuard:{assert(){return ++checks===1;}}}),/Unverified reasoning adapter/);
 assert.equal(checks,2);assert.equal(f.calls.length,0);
});
test("mock verified candidate dispatch retains existing request encoding",async()=>{
 const f=fakeFetch(),g=fixture();
 await runMultiApiChat([provider],payload,f.fetch,{stagedReasoningEnabled:true,stagedReasoningGuard:guard(g.controller)});
 assert.equal(g.bindings.length,2);assert.equal(f.calls.length,1);assert.equal(f.calls[0].body.reasoning_effort,"high");
});
test("payload cannot enable candidate and auto mode is unchanged",async()=>{
 const f=fakeFetch();
 await runMultiApiChat([provider],{...payload,stagedReasoningEnabled:true},f.fetch);
 await runMultiApiChat([provider],{...payload,reasoning:"auto"},f.fetch,{stagedReasoningEnabled:true});
 assert.equal(f.calls.length,2);assert.equal(Object.hasOwn(f.calls[1].body,"reasoning_effort"),false);
});
