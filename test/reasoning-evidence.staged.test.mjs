import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {capabilityEvidenceBytes as bytes,createEvidenceCheckedRegistry as create} from "../server/reasoning-evidence.staged.mjs";
const hash=x=>createHash("sha256").update(x).digest("hex");
function fixture(){
  const r={providerId:"p",model:"m",protocol:"openai-compatible",baseUrl:"https://example.test/v1",mode:"switchable",efforts:["high"],evidenceDigest:"",verifiedAt:100,expiresAt:200};
  const b=bytes(r);r.evidenceDigest=hash(b);
  return {records:[r],evidence:[{digest:r.evidenceDigest,bytes:b}],generation:1,clock:()=>150};
}
const binding={providerId:"p",model:"m",protocol:"openai-compatible",baseUrl:"https://example.test/v1",generation:1};
test("canonical bytes verify and bind exact adapter",()=>{
  const r=create(fixture());assert.deepEqual(r.resolve(binding),{model:"m",mode:"switchable",protocol:"openai-compatible",efforts:["high"]});
});
test("missing, corrupted, duplicate and revoked proof deny",()=>{
  for(const mutate of [x=>x.evidence=[],x=>x.evidence[0].bytes[0]^=1,x=>x.evidence.push(x.evidence[0]),x=>x.revokedDigests=[x.records[0].evidenceDigest]]){
    const f=fixture();mutate(f);assert.throws(()=>create(f),TypeError);
  }
});
test("every capability field is bound to the proof",()=>{
  for(const change of [{providerId:"q"},{model:"n"},{protocol:"anthropic"},{baseUrl:"https://example.test/v2"},{mode:"always"},{efforts:["low"]},{verifiedAt:99},{expiresAt:201}]){
    const f=fixture();Object.assign(f.records[0],change);assert.throws(()=>create(f),TypeError);
  }
});
test("arbitrary bytes with a matching digest are not capability evidence",()=>{
  const f=fixture();const b=Buffer.from("unrelated");f.records[0].evidenceDigest=hash(b);f.evidence=[{digest:hash(b),bytes:b}];
  assert.throws(()=>create(f),TypeError);
});
test("empty registry and generation mismatch deny",()=>{
  assert.equal(create().resolve(binding),null);
  assert.equal(create(fixture()).resolve({...binding,generation:2}),null);
});
test("accessor evidence and malformed revocations deny",()=>{
  const f=fixture();Object.defineProperty(f.evidence[0],"bytes",{get(){throw Error("getter");}});
  assert.throws(()=>create(f),TypeError);
  assert.throws(()=>create({...fixture(),revokedDigests:["bad"]}),TypeError);
});
