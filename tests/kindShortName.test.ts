import assert from "node:assert/strict";
import { test } from "node:test";
import { kindShortName } from "../src/lib/resourceIdentity";

test("tab badges use kubectl short names and stay short for custom kinds", () => {
  assert.equal(kindShortName("Pod"), "po");
  assert.equal(kindShortName("Deployment"), "deploy");
  assert.equal(kindShortName("Ingress"), "ing");
  assert.equal(kindShortName("Gateway"), "gateway");
  assert.equal(kindShortName("VirtualService"), "vs");
  assert.equal(kindShortName("ClusterLogDestination"), "cld");
  assert.equal(kindShortName("Somethinglong"), "someth");
});
