import { createHash, timingSafeEqual } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import { firebaseAdminCredentialsConfigured, firebaseAdminCredentialsError } from "./firebase.js";
import { OAuth2Client } from "google-auth-library";
import { ApiError, statusForCode } from "./errors.js";
import { activateDeviceSession, requireActiveDeviceSession } from "./deviceSessions.js";
import { processPlaySubscriptionNotification, verifyGlyphSubscription } from "./billing.js";
import { getGlyphLeaderboard, syncLeaderboardStats } from "./leaderboards.js";
import { getDailyGameState, getDailyHint, submitDailyGuess } from "./daily.js";
import { consumeEndlessPlay, consumeHintCredit, createRewardedAdSession, getEndlessWallet, getHintWallet, processAdMobSsv } from "./wallet.js";
import { actBoardGame, cancelBoardGame, matchmakeBoardGame } from "./boardGames.js";
import { closeGameInvite, createGameInvite, respondGameInvite, startGameInvite } from "./gameInvites.js";
import { cancelTicTacToe, matchmakeTicTacToe, submitTicTacToeMove, ticTacToeStatus } from "./ticTacToe.js";
import { getGameLeaderboard, recordGameActivity, recordGameResult } from "./gameLeaderboards.js";
import { advanceMatchRound, blockPlayer, cancelQuickMatch, changeGlyphUsername, expireMatchRound, getBlockedPlayers, getQuickMatchStatus, leaveCustomMatch, reconcileCustomMatches, reconcilePlayerMatches, removeFriend, respondFriendRequest, sendFriendRequest, setGlyphPresence, syncPublicProfilePhoto, unblockPlayer, setMatchReady, submitMatchGuess, } from "./social.js";
const firebaseAuth = getAuth();
const oidcClient = new OAuth2Client();
function respond(res, status, payload) {
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "cross-origin-resource-policy": "same-origin",
        "permissions-policy": "camera=(), microphone=(), geolocation=()",
        "strict-transport-security": "max-age=31536000",
        "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(JSON.stringify(payload));
}
function parseJsonObject(raw) {
    if (raw.length === 0)
        return {};
    let value;
    try {
        value = JSON.parse(raw);
    }
    catch {
        throw new ApiError("invalid-argument", "Request body must contain valid JSON.");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new ApiError("invalid-argument", "Request body must be a JSON object.");
    }
    return value;
}
function readJson(req) {
    const reqWithBody = req;
    if ("body" in reqWithBody && reqWithBody.body !== undefined) {
        const existingBody = reqWithBody.body;
        if (existingBody === null || existingBody === "")
            return Promise.resolve({});
        if (typeof existingBody === "string")
            return Promise.resolve().then(() => parseJsonObject(existingBody));
        if (Buffer.isBuffer(existingBody))
            return Promise.resolve().then(() => parseJsonObject(existingBody.toString("utf8")));
        if (typeof existingBody === "object" && !Array.isArray(existingBody)) {
            let serialized;
            try {
                serialized = JSON.stringify(existingBody);
            }
            catch {
                return Promise.reject(new ApiError("invalid-argument", "Request body must be a JSON object."));
            }
            if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > MAX_REQUEST_BODY_BYTES) {
                return Promise.reject(new ApiError("resource-exhausted", "Request body is too large."));
            }
            return Promise.resolve(existingBody);
        }
        return Promise.reject(new ApiError("invalid-argument", "Request body must be a JSON object."));
    }
    if (req.readableEnded)
        return Promise.resolve({});
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            reject(error);
        };
        req.on("data", (chunk) => {
            if (settled)
                return;
            total += chunk.length;
            if (total > MAX_REQUEST_BODY_BYTES) {
                fail(new ApiError("resource-exhausted", "Request body is too large."));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (settled)
                return;
            settled = true;
            try {
                resolve(parseJsonObject(chunks.length === 0 ? "" : Buffer.concat(chunks).toString("utf8")));
            }
            catch (error) {
                reject(error);
            }
        });
        req.on("aborted", () => fail(new ApiError("invalid-argument", "Request body was aborted.")));
        req.on("error", fail);
    });
}
function decodeParam(value) {
    try {
        const decoded = decodeURIComponent(value);
        if (!decoded || decoded.length > 128 || decoded.includes("/") || decoded === "." || decoded === ".." || /[\u0000-\u001f\u007f]/.test(decoded)) {
            throw new Error("Invalid route parameter.");
        }
        return decoded;
    }
    catch {
        throw new ApiError("invalid-argument", "Invalid route parameter.");
    }
}
const MAX_REQUEST_BODY_BYTES = 1_048_576;
const MAX_ADMOB_QUERY_BYTES = 8_192;
function secretsEqual(a, b) {
    const hashA = createHash("sha256").update(a).digest();
    const hashB = createHash("sha256").update(b).digest();
    return timingSafeEqual(hashA, hashB);
}
function bearer(req) {
    const header = req.headers.authorization;
    const match = typeof header === "string" ? /^Bearer\s+(.+)$/i.exec(header) : null;
    return match?.[1] ?? null;
}
export function parseApiVersionHeader(header) {
    if (header === undefined)
        return 1;
    if (header === "1")
        return 1;
    if (header === "2")
        return 2;
    if (header === "3")
        return 3;
    throw new ApiError("invalid-argument", "Unsupported Glyph API version. Supported versions are 1, 2, and 3.");
}
async function requireFirebaseUid(req, allowSessionActivation = false) {
    const token = bearer(req);
    if (!token)
        throw new ApiError("unauthenticated", "Sign in to use Glyph services.");
    let decoded;
    try {
        decoded = await firebaseAuth.verifyIdToken(token);
    }
    catch {
        throw new ApiError("unauthenticated", "Your session expired. Sign in again.");
    }
    if (!allowSessionActivation)
        await requireActiveDeviceSession(decoded.uid, decoded.glyphDeviceSessionId);
    return decoded.uid;
}
async function verifyServiceToken(req, audienceEnv, emailEnv) {
    const token = bearer(req);
    const audience = process.env[audienceEnv];
    const allowedEmail = process.env[emailEnv];
    if (!token || !audience || !allowedEmail)
        throw new ApiError("unauthenticated", "Service authentication is not configured.");
    try {
        const ticket = await oidcClient.verifyIdToken({ idToken: token, audience });
        const claims = ticket.getPayload();
        if (claims?.email !== allowedEmail || claims.email_verified !== true) {
            throw new ApiError("permission-denied", "Service identity is not allowed.");
        }
    }
    catch (error) {
        if (error instanceof ApiError)
            throw error;
        throw new ApiError("unauthenticated", "Service authentication failed.");
    }
}
function apiRequest(uid, body, params = {}, version = 1) {
    return { auth: { uid }, data: { ...body, ...params }, apiVersion: version };
}
async function dispatch(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    const path = url.pathname.replace(/\/$/, "") || "/";
    if (method === "GET" && path === "/api/health")
        return respond(res, 200, { status: "ok" });
    if (method === "GET" && path === "/api/ads/admob-ssv") {
        const rawQuery = (req.url ?? "").split("?", 2)[1]?.split("#", 1)[0] ?? "";
        if (Buffer.byteLength(rawQuery, "utf8") > MAX_ADMOB_QUERY_BYTES) {
            throw new ApiError("resource-exhausted", "The AdMob reward callback is too large.");
        }
        if (!rawQuery)
            return respond(res, 200, { status: "ready", credited: false });
        const probeParams = new URLSearchParams(rawQuery);
        // The AdMob console's URL verifier leaves these optional test fields blank.
        // Only requests with both app-issued identity fields can be reward events.
        if (!probeParams.get("user_id") || !probeParams.get("custom_data")) {
            return respond(res, 200, { status: "ready", credited: false, verificationOnly: true });
        }
        if (!firebaseAdminCredentialsConfigured) {
            throw new ApiError("unavailable", firebaseAdminCredentialsError ?? "Glyph API Firebase credentials are missing.");
        }
        return respond(res, 200, await processAdMobSsv(rawQuery));
    }
    const version = parseApiVersionHeader(req.headers["x-glyph-api-version"]);
    if (!firebaseAdminCredentialsConfigured) {
        throw new ApiError("unavailable", firebaseAdminCredentialsError ?? "Glyph API Firebase credentials are missing. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY in Vercel and redeploy.");
    }
    if (method === "POST" && path === "/api/internal/reconcile") {
        const cronSecret = process.env.CRON_SECRET;
        const token = bearer(req);
        if (!cronSecret || !token || !secretsEqual(token, cronSecret)) {
            throw new ApiError("unauthenticated", "Cron authentication failed.");
        }
        await reconcileCustomMatches();
        return respond(res, 200, { ok: true });
    }
    if (method === "POST" && path === "/api/billing/play-notifications") {
        await verifyServiceToken(req, "PLAY_RTDN_OIDC_AUDIENCE", "PLAY_RTDN_SERVICE_ACCOUNT");
        const body = await readJson(req);
        return respond(res, 200, await processPlaySubscriptionNotification(body));
    }
    if (method === "POST" && path === "/api/auth/device-session") {
        const uid = await requireFirebaseUid(req, true);
        const body = await readJson(req);
        return respond(res, 200, await activateDeviceSession(uid, body.deviceSessionId));
    }
    const uid = await requireFirebaseUid(req);
    const body = await readJson(req);
    const request = apiRequest(uid, body, {}, version);
    if (version >= 3 && method === "GET" && path === "/api/endless/wallet")
        return respond(res, 200, await getEndlessWallet(request));
    if (version >= 3 && method === "POST" && path === "/api/endless/consume")
        return respond(res, 200, await consumeEndlessPlay(request));
    if (version >= 3 && method === "POST" && path === "/api/ads/rewarded/session")
        return respond(res, 200, await createRewardedAdSession(request));
    if (version >= 3 && method === "GET" && path === "/api/hints/wallet")
        return respond(res, 200, await getHintWallet(request));
    if (version >= 3 && method === "POST" && path === "/api/hints/consume")
        return respond(res, 200, await consumeHintCredit(request));
    if (method === "POST" && path === "/api/board-games/matchmake")
        return respond(res, 200, await matchmakeBoardGame(request));
    if (method === "POST" && path === "/api/board-games/cancel")
        return respond(res, 200, await cancelBoardGame(request));
    if (method === "POST" && path === "/api/board-games/action")
        return respond(res, 200, await actBoardGame(request));
    if (method === "POST" && path === "/api/game-invites/create")
        return respond(res, 200, await createGameInvite(request));
    if (method === "POST" && path === "/api/game-invites/respond")
        return respond(res, 200, await respondGameInvite(request));
    if (method === "POST" && path === "/api/game-invites/start")
        return respond(res, 200, await startGameInvite(request));
    if (method === "POST" && path === "/api/game-invites/close")
        return respond(res, 200, await closeGameInvite(request));
    if (method === "POST" && path === "/api/tic-tac-toe/matchmake")
        return respond(res, 200, await matchmakeTicTacToe(request));
    if (method === "GET" && path === "/api/tic-tac-toe/status")
        return respond(res, 200, await ticTacToeStatus(request));
    if (method === "POST" && path === "/api/tic-tac-toe/cancel")
        return respond(res, 200, await cancelTicTacToe(request));
    if (method === "POST" && path === "/api/tic-tac-toe/move")
        return respond(res, 200, await submitTicTacToeMove(request));
    if (method === "POST" && path === "/api/social/username")
        return respond(res, 200, await changeGlyphUsername(request));
    if (method === "GET" && path === "/api/daily/state")
        return respond(res, 200, await getDailyGameState(request));
    if (method === "POST" && path === "/api/daily/hint")
        return respond(res, 200, await getDailyHint(request));
    if (method === "POST" && path === "/api/daily/guess")
        return respond(res, 200, await submitDailyGuess(request));
    if (method === "POST" && path === "/api/social/profile/photo")
        return respond(res, 200, await syncPublicProfilePhoto(request));
    if (method === "POST" && path === "/api/leaderboards/activity")
        return respond(res, 200, await recordGameActivity(request));
    if (method === "POST" && path === "/api/leaderboards/game-result")
        return respond(res, 200, await recordGameResult(request));
    if (method === "POST" && path === "/api/leaderboards/sync")
        return respond(res, 200, await syncLeaderboardStats(request));
    let gameLeaderboard = /^\/api\/leaderboards\/games\/([^/]+)$/.exec(path);
    if (method === "GET" && gameLeaderboard) {
        const gameId = decodeParam(gameLeaderboard[1]);
        return respond(res, 200, await getGameLeaderboard(apiRequest(uid, { gameId })));
    }
    if (method === "GET" && path.startsWith("/api/leaderboards/")) {
        const category = decodeParam(path.slice("/api/leaderboards/".length));
        return respond(res, 200, await getGlyphLeaderboard(apiRequest(uid, { category })));
    }
    if (method === "POST" && path === "/api/social/friend-requests")
        return respond(res, 200, await sendFriendRequest(request));
    if (method === "GET" && path === "/api/social/blocks")
        return respond(res, 200, await getBlockedPlayers(request));
    if (method === "POST" && path === "/api/matches/reconcile")
        return respond(res, 200, await reconcilePlayerMatches(request));
    if (method === "POST" && path === "/api/matches/lobbies")
        throw new ApiError("failed-precondition", "Word Guess online matches are no longer available.");
    if (method === "POST" && path === "/api/matches/duel-challenges")
        throw new ApiError("failed-precondition", "Word Guess online matches are no longer available.");
    if (method === "POST" && path === "/api/matches/quick-match")
        throw new ApiError("failed-precondition", "Word Guess online matches are no longer available.");
    if (method === "GET" && path === "/api/matches/quick-match/status")
        return respond(res, 200, await getQuickMatchStatus(request));
    if (method === "POST" && path === "/api/matches/quick-match/cancel")
        return respond(res, 200, await cancelQuickMatch(request));
    if (method === "POST" && path === "/api/billing/verify")
        return respond(res, 200, await verifyGlyphSubscription(request));
    if (method === "PUT" && path === "/api/social/presence")
        return respond(res, 200, await setGlyphPresence(request));
    let match = /^\/api\/social\/friend-requests\/([^/]+)\/response$/.exec(path);
    if ((method === "POST" || method === "PATCH") && match) {
        return respond(res, 200, await respondFriendRequest(apiRequest(uid, body, { senderUid: decodeParam(match[1]) })));
    }
    match = /^\/api\/social\/friends\/([^/]+)$/.exec(path);
    if (method === "DELETE" && match) {
        return respond(res, 200, await removeFriend(apiRequest(uid, body, { friendUid: decodeParam(match[1]) })));
    }
    match = /^\/api\/social\/blocks\/([^/]+)$/.exec(path);
    if (method === "PUT" && match) {
        return respond(res, 200, await blockPlayer(apiRequest(uid, body, { targetUid: decodeParam(match[1]) })));
    }
    if (method === "DELETE" && match) {
        return respond(res, 200, await unblockPlayer(apiRequest(uid, body, { targetUid: decodeParam(match[1]) })));
    }
    match = /^\/api\/matches\/duel-challenges\/([^/]+)\/response$/.exec(path);
    if ((method === "POST" || method === "PATCH") && match) {
        throw new ApiError("failed-precondition", "Word Guess online matches are no longer available.");
    }
    match = /^\/api\/matches\/([^/]+)\/(join|ready|start|guesses|expire|leave|advance)$/.exec(path);
    if (match) {
        const matchId = decodeParam(match[1]);
        const action = match[2];
        const matchRequest = apiRequest(uid, body, { matchId }, version);
        if (action === "join" && method === "POST")
            throw new ApiError("failed-precondition", "Word Guess online matches are no longer available.");
        if (action === "ready" && method === "PUT")
            return respond(res, 200, await setMatchReady(matchRequest));
        if (action === "start" && method === "POST")
            throw new ApiError("failed-precondition", "Word Guess online matches are no longer available.");
        if (action === "guesses" && method === "POST")
            return respond(res, 200, await submitMatchGuess(matchRequest));
        if (action === "expire" && method === "POST")
            return respond(res, 200, await expireMatchRound(matchRequest));
        if (action === "leave" && method === "POST")
            return respond(res, 200, await leaveCustomMatch(matchRequest));
        if (action === "advance" && method === "POST")
            return respond(res, 200, await advanceMatchRound(matchRequest));
    }
    respond(res, 404, { error: { code: "not-found", message: "API route not found." } });
}
export async function handleRequest(req, res) {
    await dispatch(req, res).catch((error) => {
        if (res.headersSent || res.destroyed)
            return;
        const apiError = error instanceof ApiError ? error : new ApiError("internal", "The request could not be completed.");
        if (!(error instanceof ApiError)) {
            const name = error instanceof Error ? error.name : "UnknownError";
            console.error("Glyph API request failed", { method: req.method ?? "UNKNOWN", name });
        }
        respond(res, statusForCode(apiError.code), { error: { code: apiError.code, message: apiError.message } });
    });
}
