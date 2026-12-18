// Staged signature verification only. No private keys, enrollment, I/O or runtime wiring.
import { createPublicKey, verify } from "node:crypto";
import { createEvidenceCheckedRegistry } from "./reasoning-evidence.staged.mjs";
const hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const id=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const uint=v=>Number.isSafeInteger(v)&&v>=0;
function exact(o,keys){
  if(!o||typeof o!=="object"||![Object.prototype,null].includes(Object.getPrototypeOf(o))||
    Reflect.ownKeys(o).length!==keys.length||!keys.every(k=>{
      const d=Object.getOwnPropertyDescriptor(o,k);return d?.enumerable&&Object.hasOwn(d,"value");
    }))throw TypeError("Invalid signature record");
}
function dense(a,max){
  if(!Array.isArray(a)||a.length>max||Reflect.ownKeys(a).length!==a.length+1)throw TypeError("Invalid signature array");
  return Array.from({length:a.length},(_,i)=>{
    const d=Object.getOwnPropertyDescriptor(a,String(i));
    if(!d?.enumerable||!Object.hasOwn(d,"value"))throw TypeError("Invalid signature array item");
    return d.value;
  });
}
export function approvalMessage({issuerId,keyId,evidenceDigest,generation,approvedAt,expiresAt}){
  if(!id(issuerId)||!id(keyId)||!hex(evidenceDigest)||!uint(generation)||!uint(approvedAt)||
    !uint(expiresAt)||expiresAt<=approvedAt||expiresAt-approvedAt>30*86400000)throw TypeError("Invalid approval");
  return Buffer.from(JSON.stringify(["devmoter-reasoning-approval-v1",issuerId,keyId,evidenceDigest,generation,approvedAt,expiresAt]),"utf8");
}
export function createSignedEvidenceRegistry({records=[],evidence=[],approvals=[],trustedKeys=[],revokedKeyIds=[],revokedDigests=[],generation=0,clock=Date.now}={}){
  if(!uint(generation)||typeof clock!=="function")throw TypeError("Invalid signature config");
  const t=clock();if(!uint(t))throw TypeError("Invalid clock");
  const revoked=new Set(dense(revokedKeyIds,4096));
  if([...revoked].some(v=>!id(v)))throw TypeError("Invalid revoked key ID");
  const keys=new Map();
  for(const k of dense(trustedKeys,512)){
    exact(k,["issuerId","keyId","publicKeyPem","validFrom","validUntil"]);
    if(!id(k.issuerId)||!id(k.keyId)||keys.has(k.keyId)||!uint(k.validFrom)||!uint(k.validUntil)||
       k.validUntil<=k.validFrom||typeof k.publicKeyPem!=="string"||k.publicKeyPem.length>1024||
       !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(k.publicKeyPem))throw TypeError("Invalid trusted key");
    const key=createPublicKey(k.publicKeyPem);
    if(key.asymmetricKeyType!=="ed25519")throw TypeError("Unsupported key");
    keys.set(k.keyId,{...k,key});
  }
  const proofs=new Map();
  for(const a of dense(approvals,512)){
    exact(a,["issuerId","keyId","evidenceDigest","generation","approvedAt","expiresAt","signature"]);
    const msg=approvalMessage(a),k=keys.get(a.keyId);
    if(!k||revoked.has(a.keyId)||k.issuerId!==a.issuerId||a.generation!==generation||
       a.approvedAt<k.validFrom||a.expiresAt>k.validUntil||t<a.approvedAt||t>=a.expiresAt||
       !Buffer.isBuffer(a.signature)||a.signature.length!==64||proofs.has(a.evidenceDigest)||
       !verify(null,msg,k.key,a.signature))throw TypeError("Untrusted approval");
    proofs.set(a.evidenceDigest,{approvedAt:a.approvedAt,expiresAt:a.expiresAt});
  }
  let deadline=Infinity;
  for(const r of dense(records,512)){
    exact(r,["providerId","model","protocol","baseUrl","mode","efforts","evidenceDigest","verifiedAt","expiresAt"]);
    const p=proofs.get(r.evidenceDigest);
    if(!p||p.approvedAt<r.verifiedAt||p.expiresAt<r.expiresAt)throw TypeError("Missing or insufficient approval");
    deadline=Math.min(deadline,p.expiresAt);
  }
  const registry=createEvidenceCheckedRegistry({records,evidence,revokedDigests,generation,clock});
  let last=t,failed=false;
  return Object.freeze({generation,resolve(binding){
    if(failed)return null;
    try{
      const current=clock();
      if(!uint(current)||current<last){failed=true;return null;}
      last=current;
      if(current>=deadline)return null;
      return registry.resolve(binding);
    }catch{failed=true;return null;}
  }});
}
