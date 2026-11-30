import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { PassThrough } from "node:stream";
import test from "node:test";
import handler from "../api/index.js";
import { processPlaySubscriptionNotification, verifyGlyphSubscription } from "../dist/billing.js";
import { handleRequest } from "../dist/router.js";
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
    { VERCEL: "1", FIREBASE_SERVICE_ACCOUNT_JSON: "", FIREBASE_CLIENT_EMAIL: "", FIREBASE_PRIVATE_KEY: "", GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: "{bad-json" },
    { VERCEL: "1", FIREBASE_SERVICE_ACCOUNT_JSON: "{bad-json", FIREBASE_CLIENT_EMAIL: "", FIREBASE_PRIVATE_KEY: "", GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: "" },
    { VERCEL: "1", FIREBASE_SERVICE_ACCOUNT_JSON: "", FIREBASE_CLIENT_EMAIL: "svc@example.iam.gserviceaccount.com", FIREBASE_PRIVATE_KEY: "" },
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
      FIREBASE_SERVICE_ACCOUNT_JSON: "",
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
