// Candidate only: not imported by server.mjs. No config, I/O, keys or enrollment.
import { createReasoningGenerationController } from "./reasoning-generation.staged.mjs";
import { createStagedReasoningGuard } from "./reasoning-send-guard.staged.mjs";

// Trusted composition only. The caller must never supply request-derived options.
// Legacy mode stays separate from an explicitly armed staged path. Once armed,
// disabling/revoking the staged path must not silently fall back to legacy.
export function createStagedReasoningActivation() {
  const controller = createReasoningGenerationController();
  const guard = createStagedReasoningGuard(controller);
  let armed = false, closed = false;
  const deny = () => { throw new Error("Staged reasoning unavailable"); };
  const checkedGuard = Object.freeze({
    assert(provider, model, effort) {
      if (!armed || closed) return deny();
      return guard.assert(provider, model, effort);
    }
  });
  return Object.freeze({
    // Explicit activation is intentionally not exposed in this candidate.
    // Future trusted composition requires separate approved policy and proof.
    options() {
      return Object.freeze({
        stagedReasoningEnabled: true,
        stagedReasoningGuard: checkedGuard
      });
    },
    shutdown() {
      closed = true;
      armed = false;
      controller.shutdown();
    }
  });
}
