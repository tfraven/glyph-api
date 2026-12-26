import "./firebase.js";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
const db = getFirestore();
const HEARTBEAT_REFRESH_MS = 15_000;
const PLAYER_DISCONNECT_TIMEOUT_MS = 60_000;
function uidOf(request) {
    const uid = request.auth?.uid;
    if (!uid)
        throw new ApiError("unauthenticated", "Sign in to play online Tic Tac Toe.");
    return uid;
}
function profileRef(uid) { return db.collection("publicProfiles").doc(uid); }
function ticketRef(uid) { return db.collection("ticTacToeTickets").doc(uid); }
function gameRef(id) { return db.collection("ticTacToeGames").doc(id); }
function queueRef() { return db.collection("ticTacToeQueue").doc("open"); }
function publicGame(id, data) {
    return {
        gameId: id,
        status: String(data.status ?? "WAITING"),
        xUid: String(data.xUid ?? ""),
        oUid: String(data.oUid ?? ""),
        xName: String(data.xName ?? "Player X"),
        oName: String(data.oName ?? "Player O"),
        board: Array.isArray(data.board) ? data.board : Array(9).fill(""),
        turnUid: String(data.turnUid ?? ""),
        winnerUid: typeof data.winnerUid === "string" ? data.winnerUid : null,
        forfeitedUid: typeof data.forfeitedUid === "string" ? data.forfeitedUid : null,
        draw: data.draw === true,
        updatedAtMillis: Number(data.updatedAtMillis ?? 0),
    };
}
export async function matchmakeTicTacToe(request) {
    const uid = uidOf(request);
    if (request.data.resumeGameId != null) {
        const id = request.data.resumeGameId;
        if (typeof id !== "string" || !/^[A-Za-z0-9_-]{10,64}$/.test(id))
            throw new ApiError("invalid-argument", "Invalid match ID.");
        const [game, ticket] = await Promise.all([gameRef(id).get(), ticketRef(uid).get()]);
        if (!game.exists || (game.get("xUid") !== uid && game.get("oUid") !== uid) || ticket.get("gameId") !== id) {
            throw new ApiError("permission-denied", "This match is no longer available to you.");
        }
        return publicGame(id, game.data());
    }
    const gameId = db.collection("ticTacToeGames").doc().id;
    const ticket = ticketRef(uid);
    const queue = queueRef();
    const profile = profileRef(uid);
    let result = { status: "WAITING", gameId: null };
    await db.runTransaction(async (tx) => {
        const [ticketSnap, queueSnap, profileSnap] = await Promise.all([tx.get(ticket), tx.get(queue), tx.get(profile)]);
        if (!profileSnap.exists || typeof profileSnap.get("username") !== "string") {
            throw new ApiError("failed-precondition", "Set a username before matchmaking.");
        }
        const currentId = ticketSnap.get("gameId");
        if (ticketSnap.get("status") === "MATCHED" && typeof currentId === "string") {
            const currentGame = await tx.get(gameRef(currentId));
            if (currentGame.exists && currentGame.get("status") === "PLAYING") {
                result = { ...publicGame(currentId, currentGame.data()) };
                return;
            }
        }
        const waitingUid = queueSnap.get("waitingUid");
        const waitingAt = Number(queueSnap.get("waitingAtMillis") ?? 0);
        if (typeof waitingUid !== "string" || waitingUid === uid || Date.now() - waitingAt > 120_000) {
            tx.set(queue, { waitingUid: uid, waitingAtMillis: Date.now() });
            tx.set(ticket, { status: "WAITING", gameId: null, updatedAt: FieldValue.serverTimestamp() });
            result = { status: "WAITING", gameId: null };
            return;
        }
        const opponentProfile = profileRef(waitingUid);
        const opponentTicket = ticketRef(waitingUid);
        const [opponentSnap, opponentTicketSnap] = await Promise.all([tx.get(opponentProfile), tx.get(opponentTicket)]);
        if (!opponentSnap.exists || opponentTicketSnap.get("status") !== "WAITING") {
            tx.set(queue, { waitingUid: uid, waitingAtMillis: Date.now() });
            tx.set(ticket, { status: "WAITING", gameId: null, updatedAt: FieldValue.serverTimestamp() });
            result = { status: "WAITING", gameId: null };
            return;
        }
        const firstName = String(opponentSnap.get("username") ?? "Player X");
        const secondName = String(profileSnap.get("username") ?? "Player O");
        const now = Date.now();
        const game = gameRef(gameId);
        tx.create(game, {
            status: "PLAYING",
            xUid: waitingUid,
            oUid: uid,
            xName: firstName,
            oName: secondName,
            board: Array(9).fill(""),
            turnUid: waitingUid,
            winnerUid: null,
            forfeitedUid: null,
            draw: false,
            xLastSeenAtMillis: now,
            oLastSeenAtMillis: now,
            createdAtMillis: now,
            updatedAtMillis: now,
            createdAt: FieldValue.serverTimestamp(),
        });
        tx.delete(queue);
        tx.set(ticket, { status: "MATCHED", gameId, updatedAt: FieldValue.serverTimestamp() });
        tx.set(opponentTicket, { status: "MATCHED", gameId, updatedAt: FieldValue.serverTimestamp() });
        result = {
            status: "PLAYING", gameId, xUid: waitingUid, oUid: uid, xName: firstName, oName: secondName,
            board: Array(9).fill(""), turnUid: waitingUid, winnerUid: null, forfeitedUid: null, draw: false,
            updatedAtMillis: now,
        };
    });
    return result;
}
export async function ticTacToeStatus(request) {
    const uid = uidOf(request);
    const ticket = await ticketRef(uid).get();
    let status = String(ticket.get("status") ?? "IDLE");
    const gameId = ticket.get("gameId");
    if (status === "WAITING") {
        const queue = await queueRef().get();
        if (queue.get("waitingUid") !== uid)
            status = "IDLE";
    }
    if (typeof gameId !== "string")
        return { status, gameId: null };
    const ref = gameRef(gameId);
    await db.runTransaction(async (tx) => {
        const game = await tx.get(ref);
        if (!game.exists || game.get("status") !== "PLAYING")
            return;
        const data = game.data();
        if (data.xUid !== uid && data.oUid !== uid) {
            throw new ApiError("permission-denied", "You are not in this match.");
        }
        const isX = data.xUid === uid;
        const selfField = isX ? "xLastSeenAtMillis" : "oLastSeenAtMillis";
        const opponentField = isX ? "oLastSeenAtMillis" : "xLastSeenAtMillis";
        const opponentUid = String(isX ? data.oUid : data.xUid);
        const now = Date.now();
        const selfLastSeen = Number(data[selfField] ?? data.createdAtMillis ?? now);
        const opponentLastSeen = Number(data[opponentField] ?? data.createdAtMillis ?? now);
        const updates = {};
        if (now - selfLastSeen >= HEARTBEAT_REFRESH_MS)
            updates[selfField] = now;
        if (now - opponentLastSeen >= PLAYER_DISCONNECT_TIMEOUT_MS) {
            Object.assign(updates, {
                status: "COMPLETE",
                winnerUid: uid,
                forfeitedUid: opponentUid,
                draw: false,
                updatedAtMillis: now,
                completedAt: FieldValue.serverTimestamp(),
            });
            tx.set(ticketRef(uid), { status: "COMPLETE", gameId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            tx.set(ticketRef(opponentUid), { status: "COMPLETE", gameId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }
        if (Object.keys(updates).length > 0)
            tx.update(ref, updates);
    });
    const game = await ref.get();
    if (!game.exists)
        return { status: "IDLE", gameId: null };
    return { ...publicGame(gameId, game.data()) };
}
export async function cancelTicTacToe(request) {
    const uid = uidOf(request);
    let forfeitedMatchId = null;
    await db.runTransaction(async (tx) => {
        const ticket = ticketRef(uid);
        const queue = queueRef();
        const [ticketSnap, queueSnap] = await Promise.all([tx.get(ticket), tx.get(queue)]);
        const gameId = ticketSnap.get("gameId");
        if (typeof gameId === "string") {
            const game = gameRef(gameId);
            const gameSnap = await tx.get(game);
            if (gameSnap.exists && gameSnap.get("status") === "PLAYING") {
                forfeitedMatchId = gameId;
                const opponent = gameSnap.get("xUid") === uid ? gameSnap.get("oUid") : gameSnap.get("xUid");
                const now = Date.now();
                tx.update(game, {
                    status: "COMPLETE", winnerUid: opponent, forfeitedUid: uid, draw: false,
                    updatedAtMillis: now, completedAt: FieldValue.serverTimestamp(),
                });
                if (typeof opponent === "string")
                    tx.set(ticketRef(opponent), { status: "COMPLETE", gameId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            }
        }
        if (queueSnap.get("waitingUid") === uid)
            tx.delete(queue);
        tx.set(ticket, { status: "IDLE", gameId: null, updatedAt: FieldValue.serverTimestamp() });
    });
    if (typeof forfeitedMatchId === "string") {
        const forfeitedGame = await gameRef(forfeitedMatchId).get();
        if (forfeitedGame.exists)
            return { ...publicGame(forfeitedMatchId, forfeitedGame.data()) };
    }
    return { status: "IDLE", gameId: null };
}
function winnerFor(board) {
    const lines = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
    for (const [a, b, c] of lines)
        if (board[a] && board[a] === board[b] && board[b] === board[c])
            return board[a];
    return null;
}
export async function submitTicTacToeMove(request) {
    const uid = uidOf(request);
    const gameId = request.data.gameId;
    const cell = request.data.cell;
    if (typeof gameId !== "string" || !/^[A-Za-z0-9_-]{10,64}$/.test(gameId) ||
        typeof cell !== "number" || !Number.isInteger(cell) || cell < 0 || cell > 8) {
        throw new ApiError("invalid-argument", "Choose an open Tic Tac Toe square.");
    }
    let result = {};
    await db.runTransaction(async (tx) => {
        const ref = gameRef(gameId);
        const snap = await tx.get(ref);
        if (!snap.exists)
            throw new ApiError("not-found", "This Tic Tac Toe match no longer exists.");
        const data = snap.data();
        if (data.status !== "PLAYING" || data.turnUid !== uid)
            throw new ApiError("failed-precondition", "It is not your turn.");
        const symbol = data.xUid === uid ? "X" : data.oUid === uid ? "O" : "X";
        if (data.xUid !== uid && data.oUid !== uid)
            throw new ApiError("permission-denied", "You are not in this match.");
        const board = Array.isArray(data.board) ? [...data.board] : Array(9).fill("");
        if (board[cell] !== "")
            throw new ApiError("failed-precondition", "That square is already taken.");
        board[cell] = symbol;
        const winner = winnerFor(board);
        const draw = winner === null && board.every((value) => value !== "");
        const status = winner || draw ? "COMPLETE" : "PLAYING";
        const winnerUid = winner === "X" ? String(data.xUid) : winner === "O" ? String(data.oUid) : null;
        const now = Date.now();
        tx.update(ref, {
            board,
            status,
            turnUid: status === "PLAYING" ? (symbol === "X" ? data.oUid : data.xUid) : null,
            winnerUid,
            draw,
            ...(data.xUid === uid ? { xLastSeenAtMillis: now } : { oLastSeenAtMillis: now }),
            updatedAtMillis: now,
            ...(status === "COMPLETE" ? { completedAt: FieldValue.serverTimestamp() } : {}),
        });
        if (status === "COMPLETE") {
            tx.set(ticketRef(String(data.xUid)), { status: "COMPLETE", gameId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            tx.set(ticketRef(String(data.oUid)), { status: "COMPLETE", gameId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }
        result = { status, gameId, xUid: data.xUid, oUid: data.oUid, xName: data.xName, oName: data.oName, board,
            turnUid: status === "PLAYING" ? (symbol === "X" ? data.oUid : data.xUid) : null,
            winnerUid, forfeitedUid: null, draw, updatedAtMillis: now };
    });
    return result;
}
