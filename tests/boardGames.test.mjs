import assert from "node:assert/strict";
import test from "node:test";
import { applyLudoMove, ludoMoves, reflectedY, sharedSquare, FINISH } from "../dist/boardGames.js";

test("Ludo requires six to leave the yard and exact rolls to finish", () => {
  assert.deepEqual(ludoMoves([-1, -1, 56, FINISH], 2), []);
  assert.deepEqual(ludoMoves([-1, -1, 56, FINISH], 6), [0, 1]);
  assert.deepEqual(ludoMoves([-1, 55, 56, FINISH], 2), [1]);
});
test("Ludo captures only on unprotected shared squares", () => {
  const original = [[1, -1, -1, -1], [28, -1, -1, -1]];
  const moved = applyLudoMove(original, 0, 0, 1);
  assert.equal(sharedSquare(1, 28), 2);
  assert.equal(moved.captured, true);
  assert.equal(moved.tokens[1][0], -1);
  assert.equal(original[1][0], 28);
  const safe = applyLudoMove([[7, -1, -1, -1], [34, -1, -1, -1]], 0, 0, 1);
  assert.equal(safe.captured, false);
});
test("Ludo wins only when all tokens reach home", () => {
  const result = applyLudoMove([[56, 57, 57, 57], [-1, -1, -1, -1]], 0, 0, 1);
  assert.equal(result.won, true);
  assert.throws(() => applyLudoMove([[-1, -1, -1, -1], []], 0, 0, 2));
});
test("Pong reflects the ball at both court boundaries", () => {
  assert.ok(Math.abs(reflectedY(0.8, 0.5) - 0.7) < 1e-9);
  assert.ok(Math.abs(reflectedY(0.2, -0.5) - 0.3) < 1e-9);
});
