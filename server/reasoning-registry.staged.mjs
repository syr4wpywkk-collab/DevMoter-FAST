// Staged registry; only trusted server composition may construct it.
// No built-in verified providers, network requests, persistence, or runtime wiring.
import { prepareStagedReasoning } from "./reasoning-integration.staged.mjs";

const protocols = new Set(["openai-compatible","anthropic"]);
const efforts = new Set(["low","medium","high"]);
const token = v => typeof v === "string" && /^[A-Za-z0-9_.:/-]{1,256}$/.test(v);
const digest = v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const denied = reason => ({status:"blocked",reason,canSend:false});
function exact(o, keys) {
  if (!o || typeof o !== "object" || ![Object.prototype,null].includes(Object.getPrototypeOf(o)) ||
      Reflect.ownKeys(o).length !== keys.length ||
      !keys.every(k => {
        const d=Object.getOwnPropertyDescriptor(o,k);
        return d?.enumerable && Object.hasOwn(d,"value");
      })) throw new TypeError("Invalid registry record");
}
function dense(a,max) {
  if (!Array.isArray(a) || a.length>max || Reflect.ownKeys(a).length!==a.length+1)
    throw new TypeError("Invalid registry array");
  return Array.from({length:a.length},(_,i)=>{
    const d=Object.getOwnPropertyDescriptor(a,String(i));
    if (!d?.enumerable || !Object.hasOwn(d,"value")) throw new TypeError("Invalid registry array item");
    return d.value;
  });
}
function destination(v) {
  if (typeof v!=="string" || v.length>2048 || /[\u0000-\u0020\u007f\\]/.test(v)) throw new TypeError("Invalid destination");
  const u=new URL(v);
  if (u.protocol!=="https:" || u.username || u.password || u.search || u.hash || u.href!==v)
    throw new TypeError("Destination must be canonical HTTPS URL");
  return u.href;
}
const key=(providerId,model)=>JSON.stringify([providerId,model]);
export function createTrustedReasoningRegistry({records=[],generation=0,clock=Date.now}={}) {
  if(!Number.isSafeInteger(generation)||generation<0||typeof clock!=="function") throw new TypeError("Invalid registry config");
  const map=new Map();
  let last=-Infinity;
  let clockFailed=false;
  function now(){
    if(clockFailed) throw new Error("Registry clock unavailable");
    try {
      const t=clock();
      if(!Number.isSafeInteger(t)||t<0||t<last) throw new Error("Registry clock invalid");
      last=t;return t;
    } catch(e){clockFailed=true;throw e;}
  }
  for(const rec of dense(records,512)){
    exact(rec,["providerId","model","protocol","baseUrl","mode","efforts","evidenceDigest","verifiedAt","expiresAt"]);
    const {providerId,model,protocol,baseUrl,mode,evidenceDigest,verifiedAt,expiresAt}=rec;
    const allowed=dense(rec.efforts,3);
    if(!token(providerId)||!token(model)||!protocols.has(protocol)||!["always","switchable"].includes(mode)||
       !digest(evidenceDigest)||!Number.isSafeInteger(verifiedAt)||verifiedAt<0||
       !Number.isSafeInteger(expiresAt)||expiresAt<=verifiedAt||expiresAt-verifiedAt>30*86400000||
       allowed.some(x=>!efforts.has(x))||new Set(allowed).size!==allowed.length||
       (mode==="always"?allowed.length!==0:allowed.length===0)) throw new TypeError("Invalid verified adapter");
    const url=destination(baseUrl),k=key(providerId,model);
    if(map.has(k)) throw new TypeError("Duplicate verified adapter");
    map.set(k,Object.freeze({providerId,model,protocol,baseUrl:url,mode,efforts:Object.freeze(allowed),
      evidenceDigest,verifiedAt,expiresAt}));
  }
  function resolve(binding) {
    try {
      exact(binding,["providerId","model","protocol","baseUrl","generation"]);
      if(!token(binding.providerId)||!token(binding.model)||binding.generation!==generation) return null;
      const rec=map.get(key(binding.providerId,binding.model)),t=now();
      if(!rec||rec.protocol!==binding.protocol||rec.baseUrl!==destination(binding.baseUrl)||
         t<rec.verifiedAt||t>=rec.expiresAt) return null;
      return Object.freeze({model:rec.model,mode:rec.mode,protocol:rec.protocol,efforts:Object.freeze([...rec.efforts])});
    }catch{return null;}
  }
  return Object.freeze({generation,resolve});
}

// Only a server-owned registry and independently authorized provider binding
// may be supplied here. Metadata does not authenticate the provider or evidence.
export function prepareRegisteredReasoning(registry,binding,{models,capabilities,required}={}) {
  try{
    if(typeof required!=="boolean") return denied("invalid_requirement");
    exact(binding,["providerId","model","protocol","baseUrl","generation"]);
    if(!required) return prepareStagedReasoning({models,capabilities,model:binding.model,required});
    const adapter=registry.resolve(binding);
    if(!adapter) return denied("unverified_adapter");
    return prepareStagedReasoning({models,capabilities,model:binding.model,required,verifiedAdapter:adapter});
  }catch{return denied("invalid_registry_binding");}
}
