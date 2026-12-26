import assert from "node:assert/strict";
import test from "node:test";
import { createGameInvite, respondGameInvite, startGameInvite } from "../dist/gameInvites.js";

const request = data => ({ auth: { uid: "host" }, data });

test("Game invitations require authentication and supported games", async () => {
  await assert.rejects(createGameInvite({ data: {} }), { code: "unauthenticated" });
  await assert.rejects(createGameInvite(request({ game: "word_guess", friendUids: ["friend"] })), { code: "invalid-argument" });
});

test("Only Ludo accepts up to three distinct friends", async () => {
  for (const friendUids of [[], ["host"], ["a", "a"], ["a", "b"], ["bad/path"]]) {
    await assert.rejects(createGameInvite(request({ game: "pong", friendUids })), { code: "invalid-argument" });
  }
  await assert.rejects(createGameInvite(request({ game: "ludo", friendUids: ["a", "b", "c", "d"] })), { code: "invalid-argument" });
});

test("Invalid invitation IDs and responses are rejected", async () => {
  await assert.rejects(respondGameInvite(request({ id: "bad", accept: true })), { code: "invalid-argument" });
  await assert.rejects(respondGameInvite(request({ id: "valid_id_12345", accept: "yes" })), { code: "invalid-argument" });
  await assert.rejects(startGameInvite(request({ id: "../bad" })), { code: "invalid-argument" });
});
