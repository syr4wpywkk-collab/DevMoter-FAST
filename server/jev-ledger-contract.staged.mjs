// Staged transactional contract reference, not a persistent database.
// No live wiring. A real store must provide durable atomic CAS and audit.
const terminal=new Set(["consumed","cancelled","expired","invalidated"]);
const hex=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const uuid=x=>typeof x==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const uint=x=>Number.isSafeInteger(x)&&x>=0;
const deny=()=>({status:"conflict"});
export function createLedgerContractFixture({capacity=128,beforeCommit=()=>true}={}){
  if(!uint(capacity)||capacity<1||capacity>1024||typeof beforeCommit!=="function")throw TypeError("Invalid fixture limits");
  let jobs=new Map(),events=[],epoch=0,busy=false;
  function tx(run){
    if(busy)return {status:"unavailable"};
    busy=true;
    try{
      const draft=new Map([...jobs].map(([k,v])=>[k,{...v}]));
      const audit=events.slice();
      const result=run(draft,audit);
      if(result.status!=="committed")return result;
      if(beforeCommit()!==true)return {status:"unavailable"};
      jobs=draft;events=audit;epoch=result.epoch??epoch;
      return structuredClone(result);
    }catch{return {status:"unavailable"};}finally{busy=false;}
  }
  function append(audit,j,from,at){
    audit.push({jobId:j.jobId,version:j.version,from,to:j.state,at,epoch:j.epoch});
  }
  function fence(expectedEpoch,at){
    if(!uint(at)||expectedEpoch!==epoch||!uint(epoch+1))return deny();
    return tx((draft,audit)=>{
      for(const j of draft.values())if(j.state==="pending"){
        if(at<j.issuedAt)return deny();
        j.state="invalidated";j.version++;append(audit,j,"pending",at);
      }
      return {status:"committed",epoch:epoch+1};
    });
  }
  function issue(record){
    return tx((draft,audit)=>{
      const {jobId,scopeDigest,snapshotDigest,policyDigest,issuedAt,expiresAt,writerEpoch}=record;
      if(epoch<1||writerEpoch!==epoch||!uuid(jobId)||![scopeDigest,snapshotDigest,policyDigest].every(hex)||
        !uint(issuedAt)||!uint(expiresAt)||expiresAt<=issuedAt||expiresAt-issuedAt>300000||
        draft.has(jobId)||draft.size>=capacity)return deny();
      const j={jobId,scopeDigest,snapshotDigest,policyDigest,issuedAt,expiresAt,epoch,state:"pending",version:0};
      draft.set(jobId,j);append(audit,j,null,issuedAt);
      return {status:"committed",record:j};
    });
  }
  function transition({jobId,scopeDigest,writerEpoch,expectedVersion,nextState,at}){
    return tx((draft,audit)=>{
      const j=draft.get(jobId);
      if(!j||j.scopeDigest!==scopeDigest||writerEpoch!==epoch||j.epoch!==epoch||
         j.version!==expectedVersion||j.state!=="pending"||!terminal.has(nextState)||!uint(at)||at<j.issuedAt)return deny();
      if(nextState==="expired"?at<j.expiresAt:at>=j.expiresAt)return deny();
      j.state=nextState;j.version++;append(audit,j,"pending",at);
      return {status:"committed",record:j};
    });
  }
  return Object.freeze({fence,issue,transition,
    readScoped:(jobId,scopeDigest)=>{const j=jobs.get(jobId);return j?.scopeDigest===scopeDigest?structuredClone(j):null;},
    // Fixture-only inspection, never expose this to UI.
    inspect:()=>structuredClone({epoch,events,count:jobs.size})});
}
