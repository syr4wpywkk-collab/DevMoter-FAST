// Staged Base SQLite contract. No schema execution, database opening or live wiring.
const hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const uint=v=>Number.isSafeInteger(v)&&v>=0;
const conflict=()=>({status:"conflict"});
const unknown=()=>({status:"unknown"});
// Dedicated empty scratch database only. Production migration is not provided.
export const JEV_SCRATCH_SCHEMA = `
BEGIN IMMEDIATE;
CREATE TABLE jev_meta (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL CHECK(epoch>=0), changed_at INTEGER NOT NULL CHECK(changed_at>=0));
INSERT INTO jev_meta VALUES(1,0,0);
CREATE TABLE jev_epoch_events (epoch INTEGER PRIMARY KEY, previous_epoch INTEGER NOT NULL, at_ms INTEGER NOT NULL);
CREATE TRIGGER jev_epoch_audit AFTER UPDATE ON jev_meta BEGIN
 INSERT INTO jev_epoch_events VALUES(NEW.epoch,OLD.epoch,NEW.changed_at);
END;
CREATE TABLE jev_jobs (
 job_id TEXT PRIMARY KEY, scope_digest TEXT NOT NULL, snapshot_digest TEXT NOT NULL, policy_digest TEXT NOT NULL,
 epoch INTEGER NOT NULL CHECK(epoch>0), issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','consumed','cancelled','expired','invalidated')),
 version INTEGER NOT NULL CHECK(version>=0), changed_at INTEGER NOT NULL,
 CHECK(expires_at>issued_at AND expires_at-issued_at<=300000), CHECK(changed_at>=issued_at)
);
CREATE TABLE jev_events (
 job_id TEXT NOT NULL, version INTEGER NOT NULL, previous_state TEXT, next_state TEXT NOT NULL,
 at_ms INTEGER NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(job_id,version)
);
CREATE TRIGGER jev_issue_audit AFTER INSERT ON jev_jobs BEGIN
 INSERT INTO jev_events VALUES(NEW.job_id,NEW.version,NULL,NEW.state,NEW.changed_at,NEW.epoch);
END;
CREATE TRIGGER jev_transition_guard BEFORE UPDATE ON jev_jobs
 WHEN OLD.state<>'pending' OR NEW.state='pending' OR NEW.version<>OLD.version+1
 BEGIN SELECT RAISE(ABORT,'invalid transition'); END;
CREATE TRIGGER jev_transition_audit AFTER UPDATE ON jev_jobs BEGIN
 INSERT INTO jev_events VALUES(NEW.job_id,NEW.version,OLD.state,NEW.state,NEW.changed_at,NEW.epoch);
END;
COMMIT;`;
// Read-only reconciliation: a missing or wrong-scope job is indistinguishable.
const READ=`
SELECT job_id,scope_digest,snapshot_digest,policy_digest,epoch,issued_at,expires_at,state,version,changed_at
 FROM jev_jobs WHERE job_id=?1 AND scope_digest=?2;`;
const ISSUE=`
BEGIN IMMEDIATE;
INSERT INTO jev_jobs(job_id,scope_digest,snapshot_digest,policy_digest,epoch,issued_at,expires_at,state,version,changed_at)
 SELECT ?1,?2,?3,?4,?5,?6,?7,'pending',0,?6
 WHERE EXISTS(SELECT 1 FROM jev_meta WHERE id=1 AND epoch=?5 AND epoch>0 AND changed_at<=?6)
 AND (SELECT count(*) FROM jev_jobs)<?8 AND NOT EXISTS(SELECT 1 FROM jev_jobs WHERE job_id=?1);
SELECT changes() AS affected;
COMMIT;`;
const TRANSITION=`
BEGIN IMMEDIATE;
UPDATE jev_jobs SET state=?5,version=version+1,changed_at=?6
 WHERE job_id=?1 AND scope_digest=?2 AND epoch=?3 AND version=?4 AND state='pending'
 AND EXISTS(SELECT 1 FROM jev_meta WHERE id=1 AND epoch=?3)
 AND ?6>=changed_at AND ((?5='expired' AND ?6>=expires_at) OR (?5<>'expired' AND ?6<expires_at));
SELECT changes() AS affected;
COMMIT;`;
const FENCE=`
BEGIN IMMEDIATE;
UPDATE jev_jobs SET state='invalidated',version=version+1,changed_at=?2
 WHERE state='pending' AND EXISTS(SELECT 1 FROM jev_meta WHERE id=1 AND epoch=?1 AND changed_at<=?2)
 AND NOT EXISTS(SELECT 1 FROM jev_jobs WHERE state='pending' AND changed_at>?2);
UPDATE jev_meta SET epoch=epoch+1,changed_at=?2 WHERE id=1 AND epoch=?1 AND changed_at<=?2
 AND NOT EXISTS(SELECT 1 FROM jev_jobs WHERE state='pending');
SELECT changes() AS affected;
COMMIT;`;
export function createStagedSqliteLedger(adapter,{capacity=128}={}){
 if(!adapter||adapter.engine!=="sqlite"||adapter.kind!=="sql"||typeof adapter.query!=="function"||
 !uint(capacity)||capacity<1||capacity>1024)throw TypeError("Invalid SQLite ledger adapter");
 async function run(sql,params){
  try{
   const result=await adapter.query(sql,params,{timeoutMs:10000});
   const sets=result?.results;
   if(!Array.isArray(sets)||sets.length!==1||sets[0]?.rows?.length!==1)return unknown();
   const n=sets[0].rows[0].affected;
   return n===1?{status:"committed"}:n===0?conflict():unknown();
  }catch{return unknown();}
 }
 return Object.freeze({
  issue({jobId,scopeDigest,snapshotDigest,policyDigest,writerEpoch,issuedAt,expiresAt}={}){
   if(!uuid(jobId)||![scopeDigest,snapshotDigest,policyDigest].every(hex)||!uint(writerEpoch)||writerEpoch<1||
     !uint(issuedAt)||!uint(expiresAt)||expiresAt<=issuedAt||expiresAt-issuedAt>300000)return Promise.resolve(conflict());
   return run(ISSUE,[jobId,scopeDigest,snapshotDigest,policyDigest,writerEpoch,issuedAt,expiresAt,capacity]);
  },
  transition({jobId,scopeDigest,writerEpoch,expectedVersion,nextState,at}={}){
   if(!uuid(jobId)||!hex(scopeDigest)||!uint(writerEpoch)||writerEpoch<1||!uint(expectedVersion)||!uint(at)||
     !["consumed","cancelled","expired","invalidated"].includes(nextState))return Promise.resolve(conflict());
   return run(TRANSITION,[jobId,scopeDigest,writerEpoch,expectedVersion,nextState,at]);
  },
  async readScoped(jobId,scopeDigest){
   if(!uuid(jobId)||!hex(scopeDigest))return conflict();
   try{
    const result=await adapter.query(READ,[jobId,scopeDigest],{timeoutMs:10000});
    const sets=result?.results;
    // Base's shell may emit no result set for an empty SELECT.
    if(!Array.isArray(sets))return unknown();
    if(sets.length===0)return {status:"not_found"};
    if(sets.length!==1||!Array.isArray(sets[0]?.rows))return unknown();
    if(sets[0].rows.length===0)return {status:"not_found"};
    if(sets[0].rows.length!==1)return unknown();
    const row=sets[0].rows[0];
    if(!row||row.job_id!==jobId||row.scope_digest!==scopeDigest||
       !hex(row.snapshot_digest)||!hex(row.policy_digest)||!uint(row.epoch)||row.epoch<1||
       !uint(row.issued_at)||!uint(row.expires_at)||row.expires_at<=row.issued_at||
       row.expires_at-row.issued_at>300000||!uint(row.changed_at)||row.changed_at<row.issued_at||
       !uint(row.version)||!["pending","consumed","cancelled","expired","invalidated"].includes(row.state)||
       (row.state==="pending"?(row.version!==0||row.changed_at!==row.issued_at):row.version!==1)||
       (row.state==="expired"&&row.changed_at<row.expires_at)||
       (["consumed","cancelled"].includes(row.state)&&row.changed_at>=row.expires_at))return unknown();
    return {status:"found",record:{jobId,scopeDigest,snapshotDigest:row.snapshot_digest,
     policyDigest:row.policy_digest,writerEpoch:row.epoch,issuedAt:row.issued_at,expiresAt:row.expires_at,
     state:row.state,version:row.version,changedAt:row.changed_at}};
   }catch{return unknown();}
  },
  fence(expectedEpoch,at){
   if(!uint(expectedEpoch)||!uint(expectedEpoch+1)||!uint(at))return Promise.resolve(conflict());
   return run(FENCE,[expectedEpoch,at]);
  }
 });
}
