// Staged evidence checking. Only trusted server composition may supply evidence,
// bytes, revocation state and current time. No file read, fetch, or live wiring.
import { createHash } from "node:crypto";
import { createTrustedReasoningRegistry } from "./reasoning-registry.staged.mjs";
const hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
function exact(o,keys){
  if(!o||typeof o!=="object"||![Object.prototype,null].includes(Object.getPrototypeOf(o))||
    Reflect.ownKeys(o).length!==keys.length||!keys.every(k=>{
      const d=Object.getOwnPropertyDescriptor(o,k);return d?.enumerable&&Object.hasOwn(d,"value");
    }))throw TypeError("Invalid evidence record");
}
function dense(a,max){
  if(!Array.isArray(a)||a.length>max||Reflect.ownKeys(a).length!==a.length+1)throw TypeError("Invalid evidence array");
  return Array.from({length:a.length},(_,i)=>{
    const d=Object.getOwnPropertyDescriptor(a,String(i));
    if(!d?.enumerable||!Object.hasOwn(d,"value"))throw TypeError("Invalid evidence array item");
    return d.value;
  });
}
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
// Evidence artifact binds the exact registered capability. A trusted approval
// must separately authenticate the digest and its provenance; hashing is not signing.
export function capabilityEvidenceBytes(record){
  exact(record,["providerId","model","protocol","baseUrl","mode","efforts","evidenceDigest","verifiedAt","expiresAt"]);
  const efforts=dense(record.efforts,3);
  return Buffer.from(JSON.stringify(["reasoning-evidence-v1",record.providerId,record.model,
    record.protocol,record.baseUrl,record.mode,efforts,record.verifiedAt,record.expiresAt]),"utf8");
}
export function createEvidenceCheckedRegistry({records=[],evidence=[],revokedDigests=[],generation=0,clock=Date.now}={}){
  const revoked=new Set(dense(revokedDigests,4096));
  if([...revoked].some(x=>!hex(x)))throw TypeError("Invalid revocation digest");
  const proofs=new Map();
  for(const e of dense(evidence,512)){
    exact(e,["digest","bytes"]);
    if(!hex(e.digest)||!Buffer.isBuffer(e.bytes)||e.bytes.length>16384||
      hash(e.bytes)!==e.digest||proofs.has(e.digest))throw TypeError("Invalid evidence bytes");
    proofs.set(e.digest,Buffer.from(e.bytes));
  }
  const accepted=[];
  for(const r of dense(records,512)){
    const canonical=capabilityEvidenceBytes(r);
    if(!hex(r.evidenceDigest)||revoked.has(r.evidenceDigest)||
       !proofs.has(r.evidenceDigest)||!canonical.equals(proofs.get(r.evidenceDigest)))
      throw TypeError("Missing, revoked or mismatched capability evidence");
    accepted.push(r);
  }
  // Underlying registry copies validated records and enforces exact destination,
  // generation and expiry. Revocation changes require replacing the registry and
  // fencing old references before any future runtime activation.
  return createTrustedReasoningRegistry({records:accepted,generation,clock});
}
