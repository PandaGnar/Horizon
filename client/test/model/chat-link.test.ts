// An action's Claude chat link arrives from other devices and backups, so only a claude.ai address is kept: a
// record can't plant a link that runs script or sends you somewhere else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normaliseTask } from "../../src/schema.ts";

const chat = (v: unknown) => normaliseTask({ title: "x", chatUrl: v }).chatUrl;

test("a claude.ai chat link is kept", () => {
  assert.equal(chat("https://claude.ai/code/session_01SyNCgCwZJGBWHtbPBpmeFK"), "https://claude.ai/code/session_01SyNCgCwZJGBWHtbPBpmeFK");
  assert.equal(chat("https://claude.ai/chat/0b7e1c2a-1111-2222-3333-444455556666"), "https://claude.ai/chat/0b7e1c2a-1111-2222-3333-444455556666");
});

test("anything else is dropped", () => {
  for (const bad of [
    "javascript:alert(1)", "http://claude.ai/code/session_1", "https://claude.ai.evil.example/code/session_1",
    "https://evil.example/?u=https://claude.ai/", "https://user@claude.ai.evil.example/", "//claude.ai/code", "", 42, null, undefined,
  ]) assert.equal(chat(bad), null, String(bad));
});
