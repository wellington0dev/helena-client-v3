import { test } from "node:test";
import assert from "node:assert/strict";
import { externalChannelsDisabled } from "./lab-safety.ts";

test("lab safety switch disables external channel startup only when explicitly enabled", () => {
  assert.equal(externalChannelsDisabled({ HELENA_LAB_DISABLE_EXTERNAL_CHANNELS: "1" }), true);
  assert.equal(externalChannelsDisabled({ HELENA_LAB_DISABLE_EXTERNAL_CHANNELS: "0" }), false);
  assert.equal(externalChannelsDisabled({}), false);
});
