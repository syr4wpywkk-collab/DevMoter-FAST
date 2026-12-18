import test from "node:test";
import assert from "node:assert/strict";
import {createReasoningGenerationController as create} from "../server/reasoning-generation.staged.mjs";
test("generation monotonic and failed installation does not advance",()=>{
  const c=create();assert.equal(c.install({generation:1}),true);
  assert.equal(c.install({generation:1}),false);
  assert.equal(c.install({generation:0}),false);
  assert.equal(c.install({generation:2,records:[{}]}),false);
  assert.equal(c.view().generation,1);
  assert.equal(c.install({generation:2}),true);
  assert.equal(c.view().generation,2);
});
test("invalidated generation cannot be reinstalled",()=>{
  const c=create();c.install({generation:1});const old=c.view();
  assert.equal(c.invalidate(0),false);assert.equal(c.invalidate(1),true);
  assert.equal(c.install({generation:1}),false);
  assert.equal(old.resolve({}),null);assert.equal(c.view().resolve({}),null);
  assert.equal(c.install({generation:2}),true);
  assert.equal(old.resolve({}),null);
});
test("revocation followed by invalid replacement stays denied",()=>{
  const c=create();c.install({generation:1});c.invalidate(1);
  assert.equal(c.install({generation:2,records:[{}]}),false);
  assert.equal(c.view().resolve({}),null);
});
test("shutdown is terminal",()=>{
  const c=create();c.install({generation:1});const old=c.view();c.shutdown();
  assert.equal(c.install({generation:2}),false);
  assert.equal(old.resolve({}),null);assert.equal(c.view().resolve({}),null);
});
test("empty registry cannot authorize an adapter",()=>{
  const c=create();c.install({generation:1});
  assert.equal(c.view().resolve({generation:1,providerId:"p",model:"m",protocol:"openai-compatible",baseUrl:"https://example.test/v1"}),null);
});
