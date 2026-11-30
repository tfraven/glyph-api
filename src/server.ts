import type { IncomingMessage, ServerResponse } from "node:http";
import { getAuth } from "firebase-admin/auth";
import "./firebase.js";
import { OAuth2Client } from "google-auth-library";
import { ApiError, statusForCode, type ApiRequest } from "./errors.js";
import { processPlaySubscriptionNotification, verifyGlyphSubscription } from "./billing.js";
import {
  advanceMatchRound,
  blockPlayer,
  changeGlyphUsername,
  createCustomLobby,
  expireMatchRound,
  joinCustomMatch,
  leaveCustomMatch,
  reconcileCustomMatches,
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
} from "./social.js";

const firebaseAuth = getAuth();
const oidcClient = new OAuth2Client();

function respond(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(JSON.stringify(payload));
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const existingBody = (req as IncomingMessage & { body?: unknown }).body;
    if (existingBody && typeof existingBody === "object" && !Array.isArray(existingBody)) {
      resolve(existingBody as Record<string, unknown>);
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 1_048_576) {
        reject(new ApiError("resource-exhausted", "Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new ApiError("invalid-argument", "Request body must be a JSON object.");
        }
        resolve(value as Record<string, unknown>);
      } catch (error) {
        reject(error instanceof ApiError ? error : new ApiError("invalid-argument", "Request body must contain valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(.+)$/i.exec(header) : null;
  return match?.[1] ?? null;
}

async function requireFirebaseUid(req: IncomingMessage): Promise<string> {
  const token = bearer(req);
  if (!token) throw new ApiError("unauthenticated", "Sign in to use Glyph services.");
  try {
    return (await firebaseAuth.verifyIdToken(token)).uid;
  } catch {
    throw new ApiError("unauthenticated", "Your session expired. Sign in again.");
  }
}

async function verifyServiceToken(req: IncomingMessage, audienceEnv: string, emailEnv: string): Promise<void> {
  const token = bearer(req);
  const audience = process.env[audienceEnv];
  const allowedEmail = process.env[emailEnv];
  if (!token || !audience || !allowedEmail) throw new ApiError("unauthenticated", "Service authentication is not configured.");
  try {
    const ticket = await oidcClient.verifyIdToken({ idToken: token, audience });
    const claims = ticket.getPayload();
    if (claims?.email !== allowedEmail || claims.email_verified !== true) {
      throw new ApiError("permission-denied", "Service identity is not allowed.");
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("unauthenticated", "Service authentication failed.");
  }
}

function apiRequest(uid: string, body: Record<string, unknown>, params: Record<string, string> = {}): ApiRequest {
  return { auth: { uid }, data: { ...body, ...params } };
}

async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method ?? "GET";
  const path = url.pathname.replace(/\/$/, "") || "/";

  if (method === "GET" && path === "/api/health") return respond(res, 200, { status: "ok" });

  if (method === "POST" && path === "/api/internal/reconcile") {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || bearer(req) !== cronSecret) {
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

  const body = await readJson(req);
  const uid = await requireFirebaseUid(req);
  const request = apiRequest(uid, body);

  if (method === "POST" && path === "/api/social/username") return respond(res, 200, await changeGlyphUsername(request));
  if (method === "POST" && path === "/api/social/friend-requests") return respond(res, 200, await sendFriendRequest(request));
  if (method === "POST" && path === "/api/matches/reconcile") return respond(res, 200, await reconcilePlayerMatches(request));
  if (method === "POST" && path === "/api/matches/lobbies") return respond(res, 200, await createCustomLobby(request));
  if (method === "POST" && path === "/api/matches/duel-challenges") return respond(res, 200, await sendDuelChallenge(request));
  if (method === "POST" && path === "/api/billing/verify") return respond(res, 200, await verifyGlyphSubscription(request));
  if (method === "PUT" && path === "/api/social/presence") return respond(res, 200, await setGlyphPresence(request));

  let match = /^\/api\/social\/friend-requests\/([^/]+)\/response$/.exec(path);
  if (method === "PATCH" && match) {
    return respond(res, 200, await respondFriendRequest(apiRequest(uid, body, { senderUid: decodeURIComponent(match[1]!) })));
  }
  match = /^\/api\/social\/friends\/([^/]+)$/.exec(path);
  if (method === "DELETE" && match) {
    return respond(res, 200, await removeFriend(apiRequest(uid, body, { friendUid: decodeURIComponent(match[1]!) })));
  }
  match = /^\/api\/social\/blocks\/([^/]+)$/.exec(path);
  if (method === "PUT" && match) {
    return respond(res, 200, await blockPlayer(apiRequest(uid, body, { targetUid: decodeURIComponent(match[1]!) })));
  }
  match = /^\/api\/matches\/duel-challenges\/([^/]+)\/response$/.exec(path);
  if (method === "PATCH" && match) {
    return respond(res, 200, await respondDuelChallenge(apiRequest(uid, body, { challengeId: decodeURIComponent(match[1]!) })));
  }
  match = /^\/api\/matches\/([^/]+)\/(join|ready|start|guesses|expire|leave|advance)$/.exec(path);
  if (match) {
    const matchId = decodeURIComponent(match[1]!);
    const action = match[2];
    const matchRequest = apiRequest(uid, body, { matchId });
    if (action === "join" && method === "POST") return respond(res, 200, await joinCustomMatch(matchRequest));
    if (action === "ready" && method === "PUT") return respond(res, 200, await setMatchReady(matchRequest));
    if (action === "start" && method === "POST") return respond(res, 200, await startCustomMatch(matchRequest));
    if (action === "guesses" && method === "POST") return respond(res, 200, await submitMatchGuess(matchRequest));
    if (action === "expire" && method === "POST") return respond(res, 200, await expireMatchRound(matchRequest));
    if (action === "leave" && method === "POST") return respond(res, 200, await leaveCustomMatch(matchRequest));
    if (action === "advance" && method === "POST") return respond(res, 200, await advanceMatchRound(matchRequest));
  }

  respond(res, 404, { error: { code: "not-found", message: "API route not found." } });
}

export async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await dispatch(req, res).catch((error: unknown) => {
    if (res.headersSent || res.destroyed) return;
    const apiError = error instanceof ApiError ? error : new ApiError("internal", "The request could not be completed.");
    if (!(error instanceof ApiError)) console.error("Glyph API request failed", error);
    respond(res, statusForCode(apiError.code), { error: { code: apiError.code, message: apiError.message } });
  });
}

/** Default Node handler for Vercel configurations that point directly at server.js. */
export default function vercelHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return handleRequest(req, res);
}
