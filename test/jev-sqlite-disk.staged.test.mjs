import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawn} from "node:child_process";
import {JEV_SCRATCH_SCHEMA,createStagedSqliteLedger} from "../server/jev-sqlite-ledger.staged.mjs";
// Only unique temporary directories; deliberately retained for inspection.
// Never accepts a database path from environment or command line.
const worker=`
import {DatabaseSync} from "node:sqlite";
const {file,sql,params}=JSON.parse(await new Promise(resolve=>{
 let input="";process.stdin.setEncoding("utf8");process.stdin.on("data",v=>input+=v);process.stdin.on("end",()=>resolve(input));
}));
const db=new DatabaseSync(file);
try{
 db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
 const results=[];
 for(const part of sql.split(";").map(x=>x.trim()).filter(Boolean)){
  const stmt=db.prepare(part);
  const args=Object.fromEntries([...new Set(part.match(/\\?\\d+/g)||[])].map(k=>[k,params[Number(k.slice(1))-1]]));
  if(part.startsWith("SELECT "))results.push({rows:stmt.all(args)});
  else stmt.run(args);
 }
 process.stdout.write(JSON.stringify({results}));
}catch(e){try{db.exec("ROLLBACK");}catch{}process.exitCode=1;}finally{db.close();}
`;
function fixture(){
 const directory=mkdtempSync(join(tmpdir(),"devmoter-jev-test-"));
 const file=join(directory,"isolated.sqlite");
 const db=new DatabaseSync(file);db.exec("PRAGMA synchronous=FULL;"+JEV_SCRATCH_SCHEMA);db.close();
 const adapter={engine:"sqlite",kind:"sql",query(sql,params){
  return new Promise((resolve,reject)=>{
   const child=spawn(process.execPath,["--experimental-sqlite","--input-type=module","-e",worker],{stdio:["pipe","pipe","pipe"],timeout:15000});
   let output="";child.stdout.setEncoding("utf8");child.stdout.on("data",v=>output+=v);
   child.stderr.resume();child.on("error",reject);child.stdin.on("error",reject);
   child.on("close",code=>{try{if(code!==0)throw Error("scratch worker failed");resolve(JSON.parse(output));}catch(e){reject(e);}});
   child.stdin.end(JSON.stringify({file,sql,params}));
  });
 }};
 return {file,ledger:createStagedSqliteLedger(adapter)};
}
const id="00000000-0000-4000-8000-000000000001",scope="a".repeat(64);
const record={jobId:id,scopeDigest:scope,snapshotDigest:"b".repeat(64),policyDigest:"c".repeat(64),issuedAt:10,expiresAt:20,writerEpoch:1};
const request={jobId:id,scopeDigest:scope,writerEpoch:1,expectedVersion:0,nextState:"consumed",at:15};
test("disk survives separate process reopen; competing terminal transitions commit once",async()=>{
 const {file,ledger:l}=fixture();assert.equal((await l.fence(0,0)).status,"committed");
 assert.equal((await l.issue(record)).status,"committed");
 const outcomes=await Promise.all([l.transition(request),l.transition({...request,nextState:"cancelled"})]);
 assert.deepEqual(outcomes.map(x=>x.status).sort(),["committed","conflict"]);
 const read=await l.readScoped(id,scope);assert.equal(read.status,"found");
 assert.ok(["consumed","cancelled"].includes(read.record.state));
 const db=new DatabaseSync(file,{readOnly:true});try{
  assert.equal(db.prepare("SELECT count(*) AS n FROM jev_events").get().n,2);
 }finally{db.close();}
});
test("concurrent fence and transition cannot revive prior epoch",async()=>{
 const {ledger:l}=fixture();await l.fence(0,0);await l.issue(record);
 const outcomes=await Promise.all([l.fence(1,15),l.transition(request)]);
 assert.equal(outcomes[0].status,"committed");
 assert.ok(["committed","conflict"].includes(outcomes[1].status));
 assert.equal((await l.transition(request)).status,"conflict");
 const read=await l.readScoped(id,scope);assert.ok(["consumed","invalidated"].includes(read.record.state));
});
