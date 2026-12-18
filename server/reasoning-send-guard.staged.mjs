// Staged integration boundary. No default registry, enrollment or network access.
// Construct only in trusted server composition; never deserialize from a request.
export function createStagedReasoningGuard(controller){
  if(!controller||typeof controller.view!=="function")throw TypeError("Missing registry controller");
  return Object.freeze({
    assert(provider,model,effort){
      if(!["low","medium","high"].includes(effort))throw Error("Unverified reasoning mode");
      const view=controller.view();
      const binding={providerId:provider.id,model,protocol:provider.protocol,baseUrl:provider.baseUrl,generation:view.generation};
      const adapter=view.resolve(binding);
      if(!adapter||adapter.model!==model||adapter.protocol!==provider.protocol||
         adapter.mode!=="switchable"||!adapter.efforts.includes(effort))throw Error("Unverified reasoning adapter");
      // The existing request builders only encode these explicit modes.
      if(provider.protocol==="openai-compatible"&&!["openai","gemini"].includes(provider.presetId))
        throw Error("Unsupported reasoning request encoding");
      if(!["openai-compatible","anthropic"].includes(provider.protocol))throw Error("Unsupported reasoning protocol");
      return true;
    }
  });
}
