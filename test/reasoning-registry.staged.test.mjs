import test from "node:test";
import assert from "node:assert/strict";
import {createTrustedReasoningRegistry as create,prepareRegisteredReasoning as prepare} from "../server/reasoning-registry.staged.mjs";
const record=()=>({providerId:"provider",model:"model",protocol:"openai-compatible",baseUrl:"https://example.test/v1",mode:"switchable",efforts:["high"],evidenceDigest:"a".repeat(64),verifiedAt:100,expiresAt:200});
const binding=()=>({providerId:"provider",model:"model",protocol:"openai-compatible",baseUrl:"https://example.test/v1",generation:7});
const input=()=>({models:["model"],capabilities:{model:{reasoning:{supported:true,mode:"switchable",effort:"high"}}},required:true});
const registry=(records=[record()])=>create({records,generation:7,clock:()=>150});
test("registered exact provider destination model and protocol prepare only",()=>{
  assert.deepEqual(prepare(registry(),binding(),input()),{status:"prepared",strategy:"explicit_effort",protocol:"openai-compatible",effort:"high",canSend:false});
});
test("default registry is empty and normal chat remains unchanged",()=>{
  assert.equal(prepare(registry([]),binding(),input()).status,"blocked");
  assert.deepEqual(prepare(registry([]),binding(),{...input(),required:false}),{status:"unchanged",canSend:false});
});
test("mismatched provider model destination protocol or generation denies",()=>{
  const r=registry();
  for(const change of [{providerId:"other"},{model:"other"},{baseUrl:"https://example.test/v2"},{protocol:"anthropic"},{generation:8}]){
    assert.equal(r.resolve({...binding(),...change}),null);
  }
});
test("verification window exact boundaries and rollback fail closed",()=>{
  let t=99;const r=create({records:[record()],generation:7,clock:()=>t});
  assert.equal(r.resolve(binding()),null);
  t=100;assert.ok(r.resolve(binding()));
  t=199;assert.ok(r.resolve(binding()));
  t=200;assert.equal(r.resolve(binding()),null);
  t=150;assert.equal(r.resolve(binding()),null);
  t=201;assert.equal(r.resolve(binding()),null);
});
test("registry copies inputs and returned adapter is immutable",()=>{
  const rec=record(),r=registry([rec]);rec.efforts[0]="low";rec.baseUrl="https://other.test/v1";
  const adapter=r.resolve(binding());assert.deepEqual(adapter.efforts,["high"]);
  assert.throws(()=>{adapter.efforts[0]="low";},TypeError);
  assert.equal(r.resolve({...binding(),baseUrl:rec.baseUrl}),null);
});
test("invalid evidence, destinations, duplicates, malformed arrays deny construction",()=>{
  for(const patch of [{evidenceDigest:"bad"},{baseUrl:"http://example.test/v1"},{baseUrl:"https://user@example.test/v1"},{baseUrl:"https://example.test/v1?x=1"},{baseUrl:"https://example.test/v1#x"},{efforts:["high","high"]},{efforts:Array(1)},{expiresAt:100},{mode:"always"}]){
    assert.throws(()=>registry([{...record(),...patch}]),TypeError);
  }
  assert.throws(()=>registry([record(),record()]),TypeError);
});
test("accessors and extra fields cannot supply trusted adapter",()=>{
  const rec=record();Object.defineProperty(rec,"model",{get(){throw Error("getter invoked");}});
  assert.throws(()=>registry([rec]),TypeError);
  assert.equal(registry().resolve({...binding(),verifiedAdapter:record()}),null);
});
test("registry never accepts arbitrary request fields or unverified effort",()=>{
  const i=input();i.capabilities.model.reasoning.request={messages:[]};
  assert.equal(prepare(registry(),binding(),i).status,"blocked");
  const j=input();j.capabilities.model.reasoning.effort="low";
  assert.equal(prepare(registry(),binding(),j).status,"blocked");
});
