// Staged process-local generation fence. Never exposes raw registry instances.
import { createSignedEvidenceRegistry } from "./reasoning-signature.staged.mjs";
export function createReasoningGenerationController({clock=Date.now}={}){
  let generation=-1,current=null,disabled=false,busy=false;
  function install(next){
    if(disabled||busy)return false;
    busy=true;
    try{
      const d=Object.getOwnPropertyDescriptor(next,"generation");
      if(!d||!Object.hasOwn(d,"value")||!Number.isSafeInteger(d.value)||d.value<=generation)return false;
      const candidate=createSignedEvidenceRegistry({...next,clock});
      if(candidate.generation!==d.value)return false;
      generation=d.value;current=candidate;return true;
    }catch{return false;}finally{busy=false;}
  }
  // Revocation is deny-first: no fallback to previous registry on bad replacement.
  function invalidate(expectedGeneration){
    if(busy||expectedGeneration!==generation||!current)return false;
    current=null;return true;
  }
  function shutdown(){disabled=true;current=null;}
  function view(){
    const captured=generation,instance=current;
    return Object.freeze({generation:captured,resolve(binding){
      if(disabled||!instance||current!==instance||generation!==captured)return null;
      const result=instance.resolve(binding);
      return !disabled&&current===instance&&generation===captured?result:null;
    }});
  }
  return Object.freeze({install,invalidate,shutdown,view});
}
