import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { JEV_SCRATCH_SCHEMA,createStagedSqliteLedger as create } from "../server/jev-sqlite-ledger.staged.mjs";
const id="00000000-0000-4000-8000-000000000001",scope="a".repeat(64);
const record=(patch={})=>({jobId:id,scopeDigest:scope,snapshotDigest:"b".repeat(64),policyDigest:"c".repeat(64),issuedAt:10,expiresAt:20,writerEpoch:1,...patch});
const request=(patch={})=>({jobId:id,scopeDigest:scope,writerEpoch:1,expectedVersion:0,nextState:"consumed",at:15,...patch});
// Real SQLite engine, in-memory only. This fixture implements the Base result
// shape; it is not the vendored sqlite3 shell adapter itself.
function fixture(t,capacity=128){
 const db=new DatabaseSync(":memory:");t.after(()=>db.close());db.exec(JEV_SCRATCH_SCHEMA);
 const adapter={engine:"sqlite",kind:"sql",async query(sql,params){
  const results=[];
  try{
   for(const part of sql.split(";").map(x=>x.trim()).filter(Boolean)){
    const stmt=db.prepare(part),args=Object.fromEntries([...new Set(part.match(/\?\d+/g)||[])].map(k=>[k,params[Number(k.slice(1))-1]]));
    if(part.startsWith("SELECT "))results.push({rows:stmt.all(args)});
    else stmt.run(args);
   }
   return {results};
  }catch(e){try{db.exec("ROLLBACK");}catch{}throw e;}
 }};
 return {db,ledger:create(adapter,{capacity}),adapter};
}
test("SQLite commits issue and transition with same-transaction audit",async t=>{
 const {db,ledger:l}=fixture(t);assert.equal((await l.fence(0,0)).status,"committed");
 assert.equal((await l.issue(record())).status,"committed");
 assert.equal((await l.transition(request())).status,"committed");
 assert.equal((await l.transition(request())).status,"conflict");
 assert.deepEqual(db.prepare("SELECT next_state FROM jev_events ORDER BY version").all().map(x=>x.next_state),["pending","consumed"]);
});
test("audit insertion failure rolls back state",async t=>{
 const {db,ledger:l}=fixture(t);await l.fence(0,0);await l.issue(record());
 db.exec("CREATE TRIGGER fixture_fail BEFORE INSERT ON jev_events BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
 assert.equal((await l.transition(request())).status,"unknown");
 assert.equal(db.prepare("SELECT state FROM jev_jobs").get().state,"pending");
 assert.equal(db.prepare("SELECT count(*) AS n FROM jev_events").get().n,1);
});
test("scope, version, writer epoch and exact expiry are enforced",async t=>{
 const {ledger:l}=fixture(t);await l.fence(0,0);await l.issue(record());
 for(const p of [{scopeDigest:"d".repeat(64)},{expectedVersion:1},{writerEpoch:2},{at:20},{nextState:"expired",at:19}])
  assert.equal((await l.transition(request(p))).status,"conflict");
 assert.equal((await l.transition(request({nextState:"expired",at:20}))).status,"committed");
});
test("fence rejects rollback time and invalidates pending jobs atomically",async t=>{
 const {db,ledger:l}=fixture(t);await l.fence(0,0);await l.issue(record());
 assert.equal((await l.fence(1,9)).status,"conflict");
 assert.equal(db.prepare("SELECT epoch FROM jev_meta").get().epoch,1);
 assert.equal((await l.fence(1,15)).status,"committed");
 assert.equal(db.prepare("SELECT state FROM jev_jobs").get().state,"invalidated");
 assert.equal(db.prepare("SELECT epoch FROM jev_meta").get().epoch,2);
 assert.equal((await l.transition(request())).status,"conflict");
});
test("terminal IDs remain reserved and capacity includes tombstones",async t=>{
 const {ledger:l}=fixture(t,1);await l.fence(0,0);await l.issue(record());await l.transition(request());
 assert.equal((await l.issue(record())).status,"conflict");
 assert.equal((await l.issue(record({jobId:"00000000-0000-4000-8000-000000000002"}))).status,"conflict");
});
test("ambiguous acknowledgement is unknown, not success or retry",async t=>{
 const {db,ledger:l,adapter}=fixture(t);await l.fence(0,0);await l.issue(record());
 const ambiguous=create({...adapter,async query(...args){await adapter.query(...args);throw Error("lost acknowledgement");}});
 assert.equal((await ambiguous.transition(request())).status,"unknown");
 assert.equal(db.prepare("SELECT state FROM jev_jobs").get().state,"consumed");
 assert.equal((await l.transition(request())).status,"conflict");
});

test("scoped reconciliation reads committed state without replay",async t=>{
 const {ledger:l,adapter}=fixture(t);await l.fence(0,0);await l.issue(record());
 const ambiguous=create({...adapter,async query(...args){await adapter.query(...args);throw Error("lost acknowledgement");}});
 assert.equal((await ambiguous.transition(request())).status,"unknown");
 const result=await l.readScoped(id,scope);
 assert.equal(result.status,"found");assert.equal(result.record.state,"consumed");assert.equal(result.record.version,1);
 assert.deepEqual(await l.readScoped(id,"d".repeat(64)),{status:"not_found"});
 assert.deepEqual(await l.readScoped("00000000-0000-4000-8000-000000000002",scope),{status:"not_found"});
 assert.equal((await l.transition(request())).status,"conflict");
});
test("reconciliation rejects malformed adapter output and never returns success on error",async()=>{
 for(const result of [null,{results:[{rows:[{job_id:id,scope_digest:scope}]}]},{results:[{rows:[{},{}]}]}]){
  const l=create({engine:"sqlite",kind:"sql",async query(){return result;}});
  assert.deepEqual(await l.readScoped(id,scope),{status:"unknown"});
 }
 const l=create({engine:"sqlite",kind:"sql",async query(){throw Error("unavailable");}});
 assert.deepEqual(await l.readScoped(id,scope),{status:"unknown"});
});
