import test from "node:test";
import assert from "node:assert/strict";
import {createPublicKey,verify} from "node:crypto";
import {approvalMessage,createSignedEvidenceRegistry as create} from "../server/reasoning-signature.staged.mjs";
// RFC 8032 section 7.1 TEST 1 public vector; no generated or enrolled keys.
const pub=Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a","hex");
const pem="-----BEGIN PUBLIC KEY-----\n"+Buffer.concat([Buffer.from("302a300506032b6570032100","hex"),pub]).toString("base64")+"\n-----END PUBLIC KEY-----\n";
const sig=Buffer.from("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"+"5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b","hex");
const approval=()=>({issuerId:"issuer",keyId:"fixture",evidenceDigest:"a".repeat(64),generation:1,approvedAt:100,expiresAt:200,signature:sig});
const key=()=>({issuerId:"issuer",keyId:"fixture",publicKeyPem:pem,validFrom:0,validUntil:300});
const options=()=>({trustedKeys:[key()],approvals:[approval()],generation:1,clock:()=>150});
test("RFC public vector verifies only the original empty message",()=>{
  assert.equal(verify(null,Buffer.alloc(0),createPublicKey(pem),sig),true);
  assert.equal(verify(null,approvalMessage(approval()),createPublicKey(pem),sig),false);
});
test("approval message binds domain and every field",()=>{
  const a=approval(),original=approvalMessage(a);
  for(const change of [{issuerId:"other"},{keyId:"other"},{evidenceDigest:"b".repeat(64)},{generation:2},{approvedAt:101},{expiresAt:201}])
    assert.notDeepEqual(approvalMessage({...a,...change}),original);
  assert.equal(JSON.parse(original.toString())[0],"devmoter-reasoning-approval-v1");
});
test("valid signature from unrelated domain cannot authorize evidence",()=>assert.throws(()=>create(options()),/Untrusted approval/));
test("unknown revoked mismatched expired or future issuer fails closed",()=>{
  for(const patch of [{trustedKeys:[]},{revokedKeyIds:["fixture"]},{generation:2},{clock:()=>200},{clock:()=>99},{trustedKeys:[{...key(),issuerId:"other"}]}])
    assert.throws(()=>create({...options(),...patch}),TypeError);
});
test("missing approval rejects registered capability",()=>{
  const record={providerId:"p",model:"m",protocol:"openai-compatible",baseUrl:"https://example.test/v1",mode:"always",efforts:[],evidenceDigest:"a".repeat(64),verifiedAt:100,expiresAt:200};
  assert.throws(()=>create({records:[record]}),/Missing or insufficient approval/);
});
test("empty registry denies and malformed input rejects",()=>{
  assert.equal(create().resolve({}),null);
  assert.throws(()=>create({...options(),trustedKeys:[key(),key()]}),TypeError);
  assert.throws(()=>approvalMessage({...approval(),expiresAt:100}),TypeError);
});
