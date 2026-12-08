import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { PassThrough } from "node:stream";
import test from "node:test";
import handler from "../api/index.js";
import { rewriteVercelUrl } from "../api/index.js";
import { processPlaySubscriptionNotification, verifyGlyphSubscription } from "../dist/billing.js";
import { handleRequest } from "../dist/router.js";
import { parseAdMobSsvQuery, verifyAdMobSsvSignature } from "../dist/admob.js";
import { normalizeDailyGuessSubmission } from "../dist/dailyValidation.js";
import { addVerifiedDailyResult, rebuildDailyProjectionsFromGames } from "../dist/leaderboardProjection.js";
import { canFinalizeQuickMatchCountdown, guessWasAlreadyUsed, dailyRequestWasAlreadyApplied, selectMatchWinnerUid, shouldStartQuickMatchCountdown } from "../dist/matchTransitions.js";
import { parseApiVersionHeader } from "../dist/router.js";
import {
  advanceMatchRound,
  blockPlayer,
  changeGlyphUsername,
  createCustomLobby,
  expireMatchRound,
  joinCustomMatch,
  leaveCustomMatch,
  reconcilePlayerMatches,
  removeFriend,
  respondDuelChallenge,
  respondFriendRequest,
  sendDuelChallenge,
  sendFriendRequest,
  setGlyphPresence,
  setMatchReady,
  startCustomMatch,
  submitMatchGuess,
} from "../dist/social.js";

function invokeHandler(fn, { method = "GET", url = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = new PassThrough();
    req.method = method;
    req.url = url;
    req.headers = { ...headers };
    if (body !== undefined && typeof body !== "string" && !Buffer.isBuffer(body)) {
      req.body = body;
      req.end();
    } else if (body !== undefined) {
      req.end(body);
    } else {
      req.end();
    }

    let statusCode = 200;
    let responseHeaders = {};
    const chunks = [];
    const res = {
      headersSent: false,
      destroyed: false,
      writeHead(code, hdrs = {}) {
        statusCode = code;
        responseHeaders = hdrs;
        this.headersSent = true;
      },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: statusCode,
          headers: responseHeaders,
          body: raw ? JSON.parse(raw) : null,
        });
      },
    };

    Promise.resolve(fn(req, res)).catch(reject);
  });
}

test("Vercel handler restores __glyph_route including trailing slashes and blocks traversal", async () => {
  const health = await invokeHandler(handler, { method: "GET", url: "/api/index?__glyph_route=health" });
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { status: "ok" });

  const trailing = await invokeHandler(handler, { method: "GET", url: "/api/index?__glyph_route=health/" });
  assert.equal(trailing.status, 200);
  assert.deepEqual(trailing.body, { status: "ok" });

  const traversal = await invokeHandler(handler, { method: "GET", url: "/api/index?__glyph_route=../health" });
  assert.equal(traversal.status, 401);
  assert.equal(traversal.body.error.code, "unauthenticated");

  const colonId = await invokeHandler(handler, { method: "DELETE", url: "/api/index?__glyph_route=social/friends/user:123" });
  assert.equal(colonId.status, 401);
  assert.equal(colonId.body.error.code, "unauthenticated");
  assert.equal(
    rewriteVercelUrl("/api/index?__glyph_route=ads/admob-ssv&ad_unit=unit&custom_data=a%2Fb&signature=abc&key_id=1"),
    "/api/ads/admob-ssv?ad_unit=unit&custom_data=a%2Fb&signature=abc&key_id=1",
  );
});

test("API version negotiation preserves v1/v2 and accepts v3 for wallet operations", () => {
  assert.equal(parseApiVersionHeader(undefined), 1);
  assert.equal(parseApiVersionHeader("1"), 1);
  assert.equal(parseApiVersionHeader("2"), 2);
  assert.equal(parseApiVersionHeader("3"), 3);
  assert.throws(() => parseApiVersionHeader("4"), { code: "invalid-argument" });
  assert.throws(() => parseApiVersionHeader(["3"]), { code: "invalid-argument" });
});

test("AdMob SSV signatures cover the original query and reject tampering or duplicate parameters", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const signedData = "ad_network=123&ad_unit=unit&custom_data=token_123&reward_amount=5&reward_item=endless_plays&timestamp=123456&transaction_id=0123456789abcdef0123456789abcdef&user_id=user_123";
  const signature = sign("sha256", Buffer.from(signedData), { key: privateKey, dsaEncoding: "der" }).toString("base64url");
  const query = `${signedData}&signature=${signature}&key_id=123`;
  const callback = parseAdMobSsvQuery(query);
  assert.equal(callback.signedData, signedData);
  assert.equal(callback.rewardAmount, 5);
  assert.equal(verifyAdMobSsvSignature(callback, publicKey.export({ type: "spki", format: "pem" }).toString()), true);

  const tampered = parseAdMobSsvQuery(`${signedData.replace("reward_amount=5", "reward_amount=6")}&signature=${signature}&key_id=123`);
  assert.equal(verifyAdMobSsvSignature(tampered, publicKey.export({ type: "spki", format: "pem" }).toString()), false);
  assert.throws(() => parseAdMobSsvQuery(`${signedData}&reward_amount=5&signature=${signature}&key_id=123`));
});

test("Daily submissions ignore client supplied outcomes and reject repeated guesses", () => {
  const submission = normalizeDailyGuessSubmission({
    guess: "CRANE", requestId: "11111111-1111-4111-8111-111111111111", date: "2026-12-02",
    answer: "crane", won: true, verifiedDaily: true,
  });
  assert.deepEqual(submission, { guess: "crane", requestId: "11111111-1111-4111-8111-111111111111", date: "2026-12-02" });
  assert.equal(guessWasAlreadyUsed(["crane"], "crane"), true);
  assert.equal(guessWasAlreadyUsed(["crane"], "slate"), false);
  assert.equal(dailyRequestWasAlreadyApplied([submission.requestId], submission.requestId), true);
  assert.equal(dailyRequestWasAlreadyApplied([], submission.requestId), false);
});

test("Verified Daily projection updates are incremental and keep streak boundaries", () => {
  const result = addVerifiedDailyResult(
    { dailyWins: 3, dailyGamesPlayed: 4, currentStreak: 2, maxStreak: 3 },
    { wins: 1, gamesPlayed: 2 }, true, true,
  );
  assert.deepEqual(result.daily, { dailyWins: 4, dailyGamesPlayed: 5, currentStreak: 3, maxStreak: 3, winPercent: 80 });
  assert.deepEqual(result.monthly, { wins: 2, gamesPlayed: 3, winPercent: 67 });
  const loss = addVerifiedDailyResult(result.daily, result.monthly, false, true);
  assert.equal(loss.daily.currentStreak, 0);
  assert.equal(loss.daily.maxStreak, 3);
});

test("Quick-match readiness handles old/new API versions, leave during countdown, and recovery", () => {
  const ready = {
    host: { joined: true, active: true, ready: true },
    guest: { joined: true, active: true, ready: true },
  };
  assert.equal(shouldStartQuickMatchCountdown(1, "WAITING", true, ready), false);
  assert.equal(shouldStartQuickMatchCountdown(2, "WAITING", true, ready), true);
  assert.equal(shouldStartQuickMatchCountdown(3, "WAITING", true, ready), true);
  assert.equal(shouldStartQuickMatchCountdown(3, "WAITING", true, { ...ready, guest: { ...ready.guest, ready: false } }), false);
  assert.equal(shouldStartQuickMatchCountdown(3, "IN_PROGRESS", true, ready), false);

  assert.equal(canFinalizeQuickMatchCountdown("COUNTDOWN", 3_000, 3_000, ready), true);
  assert.equal(canFinalizeQuickMatchCountdown("COUNTDOWN", 3_001, 3_000, ready), false);
  assert.equal(canFinalizeQuickMatchCountdown("CANCELLED", 1_000, 3_000, ready), false);
  assert.equal(canFinalizeQuickMatchCountdown("COUNTDOWN", 1_000, 3_000, {
    ...ready, guest: { ...ready.guest, active: false, ready: false },
  }), false);
});

test("Router enforces auth, cron secret, and safe error handling", async () => {
  const unauth = await invokeHandler(handleRequest, {
    method: "POST",
    url: "/api/social/username",
    body: [],
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.body.error.code, "unauthenticated");

  const cronNoAuth = await invokeHandler(handleRequest, {
    method: "POST",
    url: "/api/internal/reconcile",
  });
  assert.equal(cronNoAuth.status, 401);
  assert.equal(cronNoAuth.body.error.code, "unauthenticated");

  const rtdnNoAuth = await invokeHandler(handleRequest, {
    method: "POST",
    url: "/api/billing/play-notifications",
  });
  assert.equal(rtdnNoAuth.status, 401);
  assert.equal(rtdnNoAuth.body.error.code, "unauthenticated");
});

test("Malformed or missing Vercel credentials keep /api/health alive and return 503 for API routes", () => {
  const script = `
    import assert from "node:assert/strict";
    import { PassThrough } from "node:stream";
    import { handleRequest } from "./dist/router.js";

    async function call(url) {
      const req = new PassThrough();
      req.method = url === "/api/health" ? "GET" : "POST";
      req.url = url;
      req.headers = {};
      req.end();
      let status = 200;
      let raw = "";
      const res = {
        headersSent: false,
        destroyed: false,
        writeHead(c) { status = c; this.headersSent = true; },
        end(b) { raw = b ? String(b) : ""; },
      };
      await handleRequest(req, res);
      return { status, body: JSON.parse(raw) };
    }

    const health = await call("/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, { status: "ok" });

    const api = await call("/api/social/username");
    assert.equal(api.status, 503);
    assert.equal(api.body.error.code, "unavailable");
  `;

  for (const envOverrides of [
    { VERCEL: "1", FIREBASE_CLIENT_EMAIL: "", FIREBASE_PRIVATE_KEY: "", GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: "{bad-json" },
    { VERCEL: "1", FIREBASE_CLIENT_EMAIL: "svc@example.iam.gserviceaccount.com", FIREBASE_PRIVATE_KEY: "", GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: "" },
    { VERCEL: "1", FIREBASE_CLIENT_EMAIL: "", FIREBASE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n" },
  ]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, ...envOverrides },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
});

test("Individual FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY vars configure Firebase Admin", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encodedPem = privateKey.export({ type: "pkcs8", format: "pem" }).replace(/\n/g, "\\n");

  const script = `
    import assert from "node:assert/strict";
    import { firebaseAdminCredentialsConfigured, firebaseAdminCredentialsError } from "./dist/firebase.js";
    assert.equal(firebaseAdminCredentialsConfigured, true);
    assert.equal(firebaseAdminCredentialsError, undefined);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      ...process.env,
      VERCEL: "1",
      FIREBASE_PROJECT_ID: "glyph-48c66",
      FIREBASE_CLIENT_EMAIL: "firebase-adminsdk@glyph-48c66.iam.gserviceaccount.com",
      FIREBASE_PRIVATE_KEY: encodedPem,
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Social handlers reject invalid doc IDs and invalid inputs before touching Firestore", async () => {
  const badIds = ["a/b", "a\\b", ".", "..", "user 1", "__reserved__", ""];
  for (const badId of badIds) {
    await assert.rejects(
      respondFriendRequest({ auth: { uid: "u1" }, data: { senderUid: badId, accept: true } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      removeFriend({ auth: { uid: "u1" }, data: { friendUid: badId } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      blockPlayer({ auth: { uid: "u1" }, data: { targetUid: badId } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      sendDuelChallenge({ auth: { uid: "u1" }, data: { friendUid: badId, timerSeconds: 60 } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      respondDuelChallenge({ auth: { uid: "u1" }, data: { challengeId: badId, accept: true } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      joinCustomMatch({ auth: { uid: "u1" }, data: { matchId: badId } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      setMatchReady({ auth: { uid: "u1" }, data: { matchId: badId, ready: true } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      startCustomMatch({ auth: { uid: "u1" }, data: { matchId: badId } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      submitMatchGuess({ auth: { uid: "u1" }, data: { matchId: badId, guess: "about" } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      expireMatchRound({ auth: { uid: "u1" }, data: { matchId: badId } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      leaveCustomMatch({ auth: { uid: "u1" }, data: { matchId: badId } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      advanceMatchRound({ auth: { uid: "u1" }, data: { matchId: badId } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      createCustomLobby({ auth: { uid: "u1" }, data: { timerSeconds: 60, friendUids: [badId] } }),
      { code: "invalid-argument" },
    );
    await assert.rejects(
      reconcilePlayerMatches({ auth: { uid: "u1" }, data: { matchIds: [badId] } }),
      { code: "invalid-argument" },
    );
  }

  await assert.rejects(
    changeGlyphUsername({ auth: { uid: "u1" }, data: { username: "admin" } }),
    { code: "invalid-argument" },
  );
  await assert.rejects(
    sendFriendRequest({ auth: { uid: "u1" }, data: { username: "ab" } }),
    { code: "invalid-argument" },
  );
  await assert.rejects(
    setGlyphPresence({ auth: { uid: "u1" }, data: { state: "AWAY" } }),
    { code: "invalid-argument" },
  );
  await assert.rejects(
    submitMatchGuess({ auth: { uid: "u1" }, data: { matchId: "m1", guess: "zzzzz" } }),
    { code: "invalid-argument" },
  );
});

test("Billing validation rejects invalid tokens, plans, and malformed RTDN payloads", async () => {
  await assert.rejects(
    verifyGlyphSubscription({ auth: { uid: "u1" }, data: { purchaseToken: "short", productId: "glyph_plus_monthly" } }),
    { code: "invalid-argument" },
  );
  await assert.rejects(
    verifyGlyphSubscription({ auth: { uid: "u1" }, data: { purchaseToken: "x".repeat(25), productId: "invalid_plan" } }),
    { code: "invalid-argument" },
  );

  await assert.rejects(
    processPlaySubscriptionNotification({ message: { data: Buffer.from("not-json").toString("base64") } }),
    { code: "invalid-argument" },
  );

  const ignored = await processPlaySubscriptionNotification({
    message: { data: Buffer.from(JSON.stringify({ packageName: "other.app" })).toString("base64") },
  });
  assert.deepEqual(ignored, { ignored: true });
});

test("rebuildDailyProjectionsFromGames backfills streaks and monthly buckets accurately", () => {
  const rebuilt = rebuildDailyProjectionsFromGames([
    { date: "2026-11-30", won: true, guessesUsed: 3 },
    { date: "2026-12-01", won: true, guessesUsed: 4 },
    { date: "2026-12-03", won: false, guessesUsed: 6 },
    { date: "2026-12-04", won: true, guessesUsed: 2 },
    { date: "2026-12-04", won: false, guessesUsed: 6 }, // duplicate date ignored when won already exists
  ]);
  assert.deepEqual(rebuilt.overall, {
    dailyWins: 3,
    dailyGamesPlayed: 4,
    dailyWinPercent: 75,
    currentStreak: 1,
    maxStreak: 2,
    lastDailyDate: "2026-12-04",
  });
  assert.deepEqual(rebuilt.byMonth.get("2026-11"), { wins: 1, gamesPlayed: 1, winPercent: 100 });
  assert.deepEqual(rebuilt.byMonth.get("2026-12"), { wins: 2, gamesPlayed: 3, winPercent: 67 });
});

test("selectMatchWinnerUid ranks by active status, roundWins, points, and solve time", () => {
  const { winnerUid } = selectMatchWinnerUid(["a", "b"], {
    a: { active: true, roundWins: 2, points: 500, solveTimesMs: [40_000, 45_000] },
    b: { active: true, roundWins: 1, points: 500, solveTimesMs: [10_000] },
  });
  assert.equal(winnerUid, "a");

  const tie = selectMatchWinnerUid(["a", "b"], {
    a: { active: true, roundWins: 1, points: 350, solveTimesMs: [20_000] },
    b: { active: true, roundWins: 1, points: 350, solveTimesMs: [20_000] },
  });
  assert.equal(tie.winnerUid, null);
});
