import "./firebase.js";
import { randomInt } from "node:crypto";
import { getFirestore } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
const db = getFirestore();
const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
export const FINISH = 57;
export function ludoMoves(tokens, roll) {
    return tokens.flatMap((position, index) => (position === -1 ? roll === 6 : position + roll <= FINISH && position < FINISH) ? [index] : []);
}
export function sharedSquare(player, position) {
    return position >= 0 && position < 52 ? (position + player * 26) % 52 : null;
}
export function ludoSquare(player, position, playerCount) {
    return position >= 0 && position < 52 ? (position + player * (playerCount === 2 ? 26 : 13)) % 52 : null;
}
export function applyLudoMove(tokens, player, index, roll) {
    if (!ludoMoves(tokens[player], roll).includes(index))
        throw new ApiError("failed-precondition", "Choose a valid token.");
    const next = tokens.map(row => [...row]);
    const old = next[player][index];
    const position = old === -1 ? 0 : old + roll;
    next[player][index] = position;
    const square = ludoSquare(player, position, tokens.length);
    let captured = false;
    if (square !== null && !SAFE.has(square)) {
        next.forEach((row, other) => {
            if (other !== player)
                next[other] = row.map(p => {
                    if (ludoSquare(other, p, tokens.length) === square) {
                        captured = true;
                        return -1;
                    }
                    return p;
                });
        });
    }
    return { tokens: next, captured, finished: position === FINISH, won: next[player].every(p => p === FINISH) };
}
export function reflectedY(start, travel) {
    const n = ((start + travel) % 2 + 2) % 2;
    return n <= 1 ? n : 2 - n;
}
function uidOf(req) {
    if (!req.auth?.uid)
        throw new ApiError("unauthenticated", "Sign in to play online.");
    return req.auth.uid;
}
function kindOf(req) {
    const kind = req.data.kind;
    if (kind !== "ludo" && kind !== "pong")
        throw new ApiError("invalid-argument", "Unknown game.");
    return kind;
}
function validId(value) {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{10,64}$/.test(value))
        throw new ApiError("invalid-argument", "Invalid match ID.");
    return value;
}
const ticketRef = (kind, uid) => db.collection("boardGameTickets").doc(kind + "_" + uid);
const queueRef = (kind) => db.collection("boardGameQueues").doc(kind);
const gameRef = (id) => db.collection("boardGames").doc(id);
function segment(number, target, yStart = 0.5, delay = 900) {
    const sign = randomInt(2) ? 1 : -1;
    return { number, target, startAt: Date.now() + delay, duration: 950, yStart,
        travelY: sign * (0.3 + randomInt(0, 41) / 100) };
}
function activeLudoPlayers(data) {
    return Array.isArray(data.activePlayers) ? data.activePlayers
        : data.participantUids.map((_, i) => i);
}
function nextLudoPlayer(player, active, count) {
    for (let step = 1; step <= count; step++) {
        const candidate = (player + step) % count;
        if (active.includes(candidate))
            return candidate;
    }
    return player;
}
function removeLudoPlayers(data, removed) {
    const players = data.participantUids;
    const active = activeLudoPlayers(data).filter(p => !removed.includes(p));
    const forfeitedUids = [...new Set([...(data.forfeitedUids ?? []), ...removed.map(i => players[i])])];
    return {
        activePlayers: active, forfeitedUids,
        tokens: Object.fromEntries(players.map((_, i) => ["p" + i, removed.includes(i) ? Array(4).fill(-1) : data.tokens["p" + i]])),
        ...(active.length === 1 ? { status: "COMPLETE", winnerUid: players[active[0]] }
            : removed.includes(data.turn) ? { turn: nextLudoPlayer(data.turn, active, players.length), roll: 0, moves: [] } : {}),
        lastAction: "A player left the match."
    };
}
function publicGame(id, data) {
    return { ...data, gameId: id, serverNow: Date.now() };
}
export function newBoardData(kind, players, names, now) {
    return {
        kind, status: "PLAYING", participantUids: players, names,
        winnerUid: null, forfeitedUid: null, createdAtMillis: now, updatedAtMillis: now,
        lastSeen: Object.fromEntries(players.map((_, i) => ["p" + i, now])),
        ...(kind === "ludo" ? {
            tokens: Object.fromEntries(players.map((_, i) => ["p" + i, Array(4).fill(-1)])),
            activePlayers: players.map((_, i) => i), turn: 0, roll: 0, moves: [],
            lastAction: "Roll the die to begin."
        } : { scores: [0, 0], segment: segment(0, 1) })
    };
}
export async function matchmakeBoardGame(req) {
    const uid = uidOf(req), kind = kindOf(req);
    if (req.data.resumeGameId != null) {
        const id = validId(req.data.resumeGameId);
        const [game, ticket] = await Promise.all([gameRef(id).get(), ticketRef(kind, uid).get()]);
        if (!game.exists || game.get("kind") !== kind || !game.get("participantUids").includes(uid) ||
            ticket.get("gameId") !== id)
            throw new ApiError("permission-denied", "This match is no longer available to you.");
        return publicGame(id, game.data());
    }
    const count = kind === "ludo" ? Number(req.data.playerCount ?? 2) : 2;
    if (!Number.isInteger(count) || count < 2 || count > 4)
        throw new ApiError("invalid-argument", "Choose 2 to 4 Ludo players.");
    if (count > 2)
        return matchmakeLudoGroup(uid, count);
    const ticket = ticketRef(kind, uid), queue = queueRef(kind);
    const profile = db.collection("publicProfiles").doc(uid);
    const id = db.collection("boardGames").doc().id;
    return db.runTransaction(async (tx) => {
        const [t, q, p] = await Promise.all([tx.get(ticket), tx.get(queue), tx.get(profile)]);
        if (!p.exists || typeof p.get("username") !== "string")
            throw new ApiError("failed-precondition", "Set a username first.");
        const current = t.get("gameId");
        if (typeof current === "string") {
            const existing = await tx.get(gameRef(current));
            if (existing.exists && existing.get("status") === "PLAYING" &&
                (!Array.isArray(existing.get("activePlayers")) || existing.get("activePlayers").includes(existing.get("participantUids").indexOf(uid))))
                return publicGame(current, existing.data());
        }
        const waiting = q.get("uid"), now = Date.now();
        if (typeof waiting !== "string" || waiting === uid || now - Number(q.get("at") ?? 0) > 120000) {
            tx.set(queue, { uid, at: now });
            tx.set(ticket, { uid, kind, status: "WAITING", gameId: null });
            return { status: "WAITING", gameId: null, serverNow: now };
        }
        const [otherTicket, otherProfile] = await Promise.all([
            tx.get(ticketRef(kind, waiting)), tx.get(db.collection("publicProfiles").doc(waiting))
        ]);
        if (!otherProfile.exists || otherTicket.get("status") !== "WAITING" ||
            (otherTicket.get("queueKey") != null && otherTicket.get("queueKey") !== kind)) {
            tx.set(queue, { uid, at: now });
            tx.set(ticket, { uid, kind, status: "WAITING", gameId: null });
            return { status: "WAITING", gameId: null, serverNow: now };
        }
        const data = newBoardData(kind, [waiting, uid], [String(otherProfile.get("username") ?? "Player 1"), String(p.get("username"))], now);
        tx.create(gameRef(id), data);
        tx.delete(queue);
        tx.set(ticket, { uid, kind, status: "MATCHED", gameId: id });
        tx.set(ticketRef(kind, waiting), { uid: waiting, kind, status: "MATCHED", gameId: id });
        return publicGame(id, data);
    });
}
async function matchmakeLudoGroup(uid, count) {
    const ticket = ticketRef("ludo", uid), queue = db.collection("boardGameQueues").doc("ludo_" + count);
    const id = db.collection("boardGames").doc().id;
    return db.runTransaction(async (tx) => {
        const [t, q, profile] = await Promise.all([tx.get(ticket), tx.get(queue), tx.get(db.collection("publicProfiles").doc(uid))]);
        if (typeof profile.get("username") !== "string")
            throw new ApiError("failed-precondition", "Set a username first.");
        const current = t.get("gameId");
        if (typeof current === "string") {
            const game = await tx.get(gameRef(current));
            const index = game.get("participantUids")?.indexOf(uid) ?? -1;
            if (game.exists && game.get("status") === "PLAYING" && index >= 0 &&
                (!Array.isArray(game.get("activePlayers")) || game.get("activePlayers").includes(index)))
                return publicGame(current, game.data());
        }
        const candidates = Array.isArray(q.get("uids")) ? q.get("uids").filter((v) => typeof v === "string" && v !== uid).slice(0, count - 1) : [];
        const entries = await Promise.all(candidates.map(async (other) => {
            const [ticketSnap, person] = await Promise.all([tx.get(ticketRef("ludo", other)), tx.get(db.collection("publicProfiles").doc(other))]);
            return { other, ticketSnap, person };
        }));
        const now = Date.now();
        const valid = entries.filter(e => e.ticketSnap.get("status") === "WAITING" &&
            e.ticketSnap.get("queueKey") === "ludo_" + count && now - Number(e.ticketSnap.get("seenAt") ?? 0) < 120000 &&
            typeof e.person.get("username") === "string");
        if (valid.length < count - 1) {
            const uids = [...valid.map(e => e.other), uid];
            tx.set(queue, { uids });
            tx.set(ticket, { uid, kind: "ludo", status: "WAITING", gameId: null, queueKey: "ludo_" + count, seenAt: now });
            return { status: "WAITING", gameId: null, serverNow: now };
        }
        const players = [...valid.map(e => e.other), uid];
        const names = [...valid.map(e => String(e.person.get("username"))), String(profile.get("username"))];
        const data = newBoardData("ludo", players, names, now);
        tx.create(gameRef(id), data);
        tx.delete(queue);
        players.forEach(p => tx.set(ticketRef("ludo", p), { uid: p, kind: "ludo", status: "MATCHED", gameId: id }));
        return publicGame(id, data);
    });
}
export async function cancelBoardGame(req) {
    const uid = uidOf(req), kind = kindOf(req);
    return db.runTransaction(async (tx) => {
        const ticket = ticketRef(kind, uid), queue = queueRef(kind);
        const [t, q] = await Promise.all([tx.get(ticket), tx.get(queue)]);
        const id = t.get("gameId");
        let result = { status: "IDLE", gameId: null };
        if (typeof id === "string") {
            const ref = gameRef(id), g = await tx.get(ref);
            if (g.exists && g.get("status") === "PLAYING") {
                const players = g.get("participantUids");
                if (!players.includes(uid))
                    throw new ApiError("permission-denied", "Not your match.");
                const index = players.indexOf(uid);
                const update = g.get("kind") === "ludo" && activeLudoPlayers(g.data()).length > 2
                    ? { ...removeLudoPlayers(g.data(), [index]), updatedAtMillis: Date.now() }
                    : { status: "COMPLETE", winnerUid: players.find((_, i) => i !== index && (g.get("kind") !== "ludo" || activeLudoPlayers(g.data()).includes(i))),
                        forfeitedUid: uid, updatedAtMillis: Date.now() };
                tx.update(ref, update);
                result = publicGame(id, { ...g.data(), ...update });
            }
            else if (g.exists && g.get("participantUids").includes(uid)) {
                result = publicGame(id, g.data());
            }
        }
        if (q.get("uid") === uid)
            tx.delete(queue);
        tx.set(ticket, { uid, kind, status: "IDLE", gameId: null });
        return result;
    });
}
export async function actBoardGame(req) {
    const uid = uidOf(req), kind = kindOf(req), id = validId(req.data.gameId);
    return db.runTransaction(async (tx) => {
        const ref = gameRef(id), snap = await tx.get(ref);
        if (!snap.exists || snap.get("kind") !== kind)
            throw new ApiError("not-found", "Match not found.");
        const data = snap.data(), players = data.participantUids;
        const player = players.indexOf(uid);
        if (player < 0)
            throw new ApiError("permission-denied", "Not your match.");
        if (data.status !== "PLAYING")
            return publicGame(id, data);
        if (kind === "ludo" && !activeLudoPlayers(data).includes(player))
            throw new ApiError("failed-precondition", "You left this match.");
        let update;
        if (req.data.action === "heartbeat") {
            if (kind === "ludo") {
                const now = Date.now(), active = activeLudoPlayers(data), seen = data.lastSeen ?? {};
                const stale = active.filter(i => i !== player && now - Number(seen["p" + i] ?? data.createdAtMillis) > 60_000);
                const change = stale.length ? removeLudoPlayers(data, stale) : {};
                const update = { ...change, lastSeen: { ...seen, ["p" + player]: now }, updatedAtMillis: now };
                tx.update(ref, update);
                return publicGame(id, { ...data, ...update });
            }
            const now = Date.now(), other = 1 - player;
            const seen = data.lastSeen ?? { p0: data.createdAtMillis, p1: data.createdAtMillis };
            if (now - Number(seen["p" + other]) > 60_000) {
                update = { status: "COMPLETE", winnerUid: uid, forfeitedUid: players[other] };
            }
            else {
                update = { lastSeen: { ...seen, ["p" + player]: now } };
            }
            update.updatedAtMillis = now;
            tx.update(ref, update);
            return publicGame(id, { ...data, ...update });
        }
        if (kind === "ludo") {
            const active = activeLudoPlayers(data);
            const tokens = players.map((_, i) => data.tokens["p" + i]);
            if (data.turn !== player)
                throw new ApiError("failed-precondition", "Wait for your turn.");
            if (req.data.action === "roll" && data.roll === 0) {
                const roll = randomInt(1, 7), moves = ludoMoves(tokens[player], roll);
                update = moves.length ? { roll, moves, lastAction: `Rolled ${roll}. Choose a token.` }
                    : { roll: 0, moves: [], turn: nextLudoPlayer(player, active, players.length), lastAction: `Rolled ${roll}. No moves available.` };
            }
            else if (req.data.action === "move" && Number.isInteger(req.data.token) && data.roll > 0) {
                const result = applyLudoMove(tokens, player, Number(req.data.token), data.roll);
                const extra = data.roll === 6 || result.captured || result.finished;
                update = { tokens: Object.fromEntries(result.tokens.map((row, i) => ["p" + i, row])), roll: 0, moves: [],
                    turn: extra ? player : nextLudoPlayer(player, active, players.length),
                    lastAction: result.captured ? "Token captured." : result.finished ? "Token reached home." : "Token moved.",
                    ...(result.won ? { status: "COMPLETE", winnerUid: uid } : {}) };
            }
            else
                throw new ApiError("failed-precondition", "Invalid Ludo action.");
        }
        else {
            if (req.data.action !== "resolve")
                throw new ApiError("invalid-argument", "Invalid Pong action.");
            const ball = data.segment, now = Date.now();
            if (req.data.number !== ball.number || now < ball.startAt + ball.duration + (player === ball.target ? 250 : 3000)) {
                return publicGame(id, data);
            }
            const paddle = await tx.get(ref.collection("paddles").doc(players[ball.target]));
            const y = reflectedY(ball.yStart, ball.travelY);
            const stamp = paddle.get("updatedAt");
            const paddleY = stamp && stamp.toMillis() <= ball.startAt + ball.duration + 250 ? Number(paddle.get("y")) : 0.5;
            const hit = Math.abs(y - paddleY) <= 0.14;
            if (hit)
                update = { segment: segment(ball.number + 1, 1 - ball.target, y, 120) };
            else {
                const scores = [...data.scores];
                scores[1 - ball.target] = scores[1 - ball.target] + 1;
                update = scores[1 - ball.target] >= 5
                    ? { scores, status: "COMPLETE", winnerUid: players[1 - ball.target] }
                    : { scores, segment: segment(ball.number + 1, ball.target) };
            }
        }
        update.updatedAtMillis = Date.now();
        tx.update(ref, update);
        return publicGame(id, { ...data, ...update });
    });
}
