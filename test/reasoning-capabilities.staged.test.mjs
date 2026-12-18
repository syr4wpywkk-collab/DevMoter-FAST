import test from "node:test";
import assert from "node:assert/strict";
import { normalizeStagedCapabilities as normalize, stagedCapabilityFor as lookup } from "../server/reasoning-capabilities.staged.mjs";

test("accepts explicitly configured model and bounded effort", () => {
  const result = normalize({m:{reasoning:{supported:true,mode:"switchable",effort:"high"}}},["m"]);
  assert.equal(Object.getPrototypeOf(result),null);
  assert.deepEqual(lookup(result,"m"),{reasoning:{supported:true,mode:"switchable",effort:"high"}});
  assert.equal(lookup(result,"unknown"),null);
});
test("rejects unknown keys and arbitrary request overrides", () => {
  for (const reasoning of [
    {supported:true,request:{tools:[]}},
    {supported:true,mode:"switchable",effort:"max"},
    {supported:false,mode:"switchable",effort:"high"},
    {supported:true,mode:"always",effort:"low"},
    {supported:"true"},
    {supported:true,extra:1}
  ]) assert.throws(()=>normalize({m:{reasoning}},["m"]),TypeError);
  assert.throws(()=>normalize({other:{reasoning:{supported:true}}},["m"]),TypeError);
});
test("rejects inherited, accessor and prototype-shaped data", () => {
  assert.throws(()=>normalize(JSON.parse('{"__proto__":{"reasoning":{"supported":true}}}'),["__proto__"]),TypeError);
  assert.throws(()=>normalize({m:{reasoning:Object.create({supported:true})}},["m"]),TypeError);
  const bad = {m:{reasoning:{get supported(){throw new Error("getter must not run")}}}};
  assert.throws(()=>normalize(bad,["m"]),TypeError);
  assert.equal(lookup(Object.create({m:{reasoning:{supported:true}}}),"m"),null);
  assert.equal(lookup({},"constructor"),null);
});
test("rejects oversized maps and malformed input", () => {
  assert.throws(()=>normalize({},Array.from({length:257},(_,i)=>String(i))),TypeError);
  assert.throws(()=>normalize([],["m"]),TypeError);
  assert.equal(lookup(normalize(null,["m"]),"m"),null);
});

test("lookup does not execute accessor properties", () => {
  const map = { get m() { throw new Error("getter must not run"); } };
  assert.equal(lookup(map,"m"),null);
});
