import test from "node:test";
import assert from "node:assert/strict";
import {prepareStagedReasoning as prepare} from "../server/reasoning-integration.staged.mjs";
const input=()=>({models:["m"],model:"m",required:true,capabilities:{m:{reasoning:{supported:true,mode:"switchable",effort:"high"}}},
  verifiedAdapter:{model:"m",mode:"switchable",protocol:"openai-compatible",efforts:["high"]}});
test("normal chat remains unchanged and no request is sent",()=>{
  assert.deepEqual(prepare({...input(),required:false}),{status:"unchanged",canSend:false});
});
test("verified adapter yields bounded explicit effort plan",()=>{
  assert.deepEqual(prepare(input()),{status:"prepared",strategy:"explicit_effort",protocol:"openai-compatible",effort:"high",canSend:false});
});
test("unknown model, absent capability and absent adapter deny",()=>{
  for(const change of [{model:"other"},{capabilities:{}},{verifiedAdapter:null}])
    assert.equal(prepare({...input(),...change}).status,"blocked");
});
test("adapter mismatch and unsupported effort deny",()=>{
  for(const change of [{model:"other"},{mode:"always"},{protocol:"custom"},{efforts:["low"]},{efforts:["max"]},{extra:1}]){
    const i=input();Object.assign(i.verifiedAdapter,change);
    assert.equal(prepare(i).status,"blocked");
  }
});
test("arbitrary upstream request overrides denied",()=>{
  const i=input();i.capabilities.m.reasoning.request={messages:[]};
  assert.equal(prepare(i).status,"blocked");
});
test("native always mode requires matching verified adapter",()=>{
  const i=input();i.capabilities.m.reasoning={supported:true,mode:"always"};
  i.verifiedAdapter.mode="always";i.verifiedAdapter.efforts=[];
  assert.deepEqual(prepare(i),{status:"prepared",strategy:"native_always",canSend:false});
});
test("adapter accessors do not execute",()=>{
  const i=input();Object.defineProperty(i.verifiedAdapter,"mode",{get(){throw Error("unexpected getter");}});
  assert.equal(prepare(i).reason,"invalid_adapter");
});
