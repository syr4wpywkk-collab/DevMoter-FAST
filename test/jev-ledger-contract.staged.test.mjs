import test from "node:test";
import assert from "node:assert/strict";
import {createLedgerContractFixture as create} from "../server/jev-ledger-contract.staged.mjs";
const id="00000000-0000-4000-8000-000000000001",scope="a".repeat(64);
const record=(patch={})=>({jobId:id,scopeDigest:scope,snapshotDigest:"b".repeat(64),policyDigest:"c".repeat(64),issuedAt:10,expiresAt:20,writerEpoch:1,...patch});
const request=(patch={})=>({jobId:id,scopeDigest:scope,writerEpoch:1,expectedVersion:0,nextState:"consumed",at:15,...patch});
const setup=opts=>{const l=create(opts);assert.equal(l.fence(0,0).status,"committed");return l;};
test("atomic issue and transition append exactly one event each",()=>{
  const l=setup();assert.equal(l.issue(record()).status,"committed");
  assert.equal(l.transition(request()).status,"committed");
  assert.equal(l.transition(request()).status,"conflict");
  assert.equal(l.transition(request({nextState:"cancelled",expectedVersion:1})).status,"conflict");
  assert.deepEqual(l.inspect().events.map(e=>e.to),["pending","consumed"]);
});
test("cross scope and stale version do not mutate state or audit",()=>{
  const l=setup();l.issue(record());
  for(const patch of [{scopeDigest:"d".repeat(64)},{expectedVersion:1},{writerEpoch:2}])
    assert.equal(l.transition(request(patch)).status,"conflict");
  assert.equal(l.inspect().events.length,1);
  assert.equal(l.readScoped(id,"d".repeat(64)),null);
});
test("exact deadline requires expired transition",()=>{
  const l=setup();l.issue(record());
  assert.equal(l.transition(request({at:20})).status,"conflict");
  assert.equal(l.transition(request({at:19,nextState:"expired"})).status,"conflict");
  assert.equal(l.transition(request({at:20,nextState:"expired"})).status,"committed");
});
test("restart fence invalidates pending jobs and rejects old writers",()=>{
  const l=setup();l.issue(record());
  assert.equal(l.fence(1,15).epoch,2);
  assert.equal(l.readScoped(id,scope).state,"invalidated");
  assert.equal(l.transition(request()).status,"conflict");
  assert.equal(l.issue(record({jobId:"00000000-0000-4000-8000-000000000002"})).status,"conflict");
  assert.equal(l.fence(1,16).status,"conflict");
});
test("simulated commit failure rolls back state and audit",()=>{
  let allowed=true;const l=setup({beforeCommit:()=>allowed});l.issue(record());
  allowed=false;assert.equal(l.transition(request()).status,"unavailable");
  assert.equal(l.fence(1,15).status,"unavailable");
  assert.equal(l.inspect().epoch,1);
  assert.equal(l.readScoped(id,scope).state,"pending");
  assert.equal(l.inspect().events.length,1);
  allowed=true;assert.equal(l.transition(request()).status,"committed");
});
test("terminal tombstone prevents reuse and capacity exhaustion denies",()=>{
  const l=setup({capacity:1});l.issue(record());l.transition(request());
  assert.equal(l.issue(record()).status,"conflict");
  assert.equal(l.issue(record({jobId:"00000000-0000-4000-8000-000000000002"})).status,"conflict");
  const read=l.readScoped(id,scope);read.state="pending";
  assert.equal(l.readScoped(id,scope).state,"consumed");
});
test("invalid identifiers and deadlines cannot enter ledger",()=>{
  const l=setup();
  for(const patch of [{jobId:"bad"},{scopeDigest:"bad"},{expiresAt:10},{expiresAt:400000},{writerEpoch:0}])
    assert.equal(l.issue(record(patch)).status,"conflict");
  assert.equal(l.inspect().count,0);
});
