import "./firebase.js";
import { getFirestore } from "firebase-admin/firestore";
import { ApiError, type ApiRequest } from "./errors.js";
import { newBoardData } from "./boardGames.js";

const db = getFirestore();
type Game = "ludo" | "pong" | "tic_tac_toe";
const lobbyRef = (id: string) => db.collection("gameInviteLobbies").doc(id);
const inboxRef = (uid: string, id: string) => db.collection("users").doc(uid).collection("gameInvites").doc(id);
const ticketRef = (game: Game, uid: string) => game === "tic_tac_toe"
  ? db.collection("ticTacToeTickets").doc(uid)
  : db.collection("boardGameTickets").doc(game + "_" + uid);
function uidOf(req: ApiRequest) {
  if (!req.auth?.uid) throw new ApiError("unauthenticated", "Sign in to invite friends.");
  return req.auth.uid;
}
function idOf(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{10,64}$/.test(value)) throw new ApiError("invalid-argument", "Invalid invitation.");
  return value;
}
function mirror(tx: FirebaseFirestore.Transaction, id: string, lobby: FirebaseFirestore.DocumentData) {
  (lobby.members as string[]).forEach(uid => tx.set(inboxRef(uid, id), { ...lobby, id }));
}
async function checkFriends(tx: FirebaseFirestore.Transaction, host: string, friends: string[]) {
  await Promise.all(friends.map(async friend => {
    const [a, b, blockA, blockB] = await Promise.all([
      tx.get(db.doc(`users/${host}/friends/${friend}`)), tx.get(db.doc(`users/${friend}/friends/${host}`)),
      tx.get(db.doc(`users/${host}/blocks/${friend}`)), tx.get(db.doc(`users/${friend}/blocks/${host}`))
    ]);
    if (!a.exists || !b.exists || blockA.exists || blockB.exists) throw new ApiError("permission-denied", "Only unblocked friends can be invited.");
  }));
}
function ensureOpen(lobby: FirebaseFirestore.DocumentData | undefined) {
  if (!lobby || lobby.status !== "OPEN" || Number(lobby.expiresAt) < Date.now())
    throw new ApiError("failed-precondition", "This invitation has expired or closed.");
}

export async function createGameInvite(req: ApiRequest) {
  const host = uidOf(req), game = req.data.game as Game;
  if (!["ludo", "pong", "tic_tac_toe"].includes(game)) throw new ApiError("invalid-argument", "Choose a supported game.");
  const friends = req.data.friendUids;
  if (!Array.isArray(friends) || friends.length < 1 || friends.length > (game === "ludo" ? 3 : 1) ||
    friends.some(f => typeof f !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(f) || f === host) ||
    new Set(friends).size !== friends.length) throw new ApiError("invalid-argument", "Choose valid friends.");
  const ref = db.collection("gameInviteLobbies").doc();
  await db.runTransaction(async tx => {
    await checkFriends(tx, host, friends);
    const members = [host, ...friends];
    const profiles = await Promise.all(members.map(uid => tx.get(db.collection("publicProfiles").doc(uid))));
    if (profiles.some(p => typeof p.get("username") !== "string")) throw new ApiError("failed-precondition", "A player has no username.");
    const lobby = { game, hostUid: host, members, names: profiles.map(p => p.get("username")),
      accepted: [host], declined: [], status: "OPEN", gameId: null, expiresAt: Date.now() + 600_000 };
    tx.create(ref, lobby); mirror(tx, ref.id, lobby);
  });
  return { id: ref.id };
}

export async function respondGameInvite(req: ApiRequest) {
  const uid = uidOf(req), id = idOf(req.data.id);
  if (typeof req.data.accept !== "boolean") throw new ApiError("invalid-argument", "Choose accept or decline.");
  return db.runTransaction(async tx => {
    const ref = lobbyRef(id), snap = await tx.get(ref), lobby = snap.data();
    ensureOpen(lobby);
    if (uid === lobby!.hostUid || !(lobby!.members as string[]).includes(uid)) throw new ApiError("permission-denied", "Not your invitation.");
    await checkFriends(tx, lobby!.hostUid, [uid]);
    const accepted = (lobby!.accepted as string[]).filter(p => p !== uid);
    const declined = (lobby!.declined as string[]).filter(p => p !== uid);
    (req.data.accept ? accepted : declined).push(uid);
    const next = { ...lobby, accepted, declined };
    tx.update(ref, { accepted, declined }); mirror(tx, id, next);
    return { id };
  });
}

export async function startGameInvite(req: ApiRequest) {
  const uid = uidOf(req), id = idOf(req.data.id);
  return db.runTransaction(async tx => {
    const ref = lobbyRef(id), snap = await tx.get(ref), lobby = snap.data();
    ensureOpen(lobby);
    if (lobby!.hostUid !== uid) throw new ApiError("permission-denied", "Only the host can start.");
    const game = lobby!.game as Game, members = lobby!.members as string[];
    const players = members.filter(p => (lobby!.accepted as string[]).includes(p));
    if (players.length < 2 || (game !== "ludo" && players.length !== 2)) throw new ApiError("failed-precondition", "Wait for a friend to accept.");
    await checkFriends(tx, uid, players.filter(p => p !== uid));
    const tickets = await Promise.all(players.map(p => tx.get(ticketRef(game, p))));
    const currentIds = tickets.map(t => t.get("gameId") as unknown);
    const collection = game === "tic_tac_toe" ? "ticTacToeGames" : "boardGames";
    const existing = await Promise.all(currentIds.map(current => typeof current === "string" ? tx.get(db.collection(collection).doc(current)) : null));
    if (existing.some((g, i) => g?.exists && g.get("status") === "PLAYING" &&
      (!Array.isArray(g.get("activePlayers")) || g.get("activePlayers").includes(
        (g.get("participantUids") as string[]).indexOf(players[i]!))))) {
      throw new ApiError("failed-precondition", "A player is already in a match.");
    }
    const names = players.map(p => (lobby!.names as string[])[members.indexOf(p)]!);
    const gameRef = db.collection(collection).doc(), now = Date.now();
    if (game === "tic_tac_toe") {
      tx.create(gameRef, { status: "PLAYING", xUid: players[0], oUid: players[1], xName: names[0], oName: names[1],
        board: Array(9).fill(""), turnUid: players[0], winnerUid: null, forfeitedUid: null, draw: false,
        xLastSeenAtMillis: now, oLastSeenAtMillis: now, createdAtMillis: now, updatedAtMillis: now });
    } else tx.create(gameRef, newBoardData(game, players, names, now));
    players.forEach(p => tx.set(ticketRef(game, p), { uid: p, kind: game, status: "MATCHED", gameId: gameRef.id }));
    const next = { ...lobby, status: "STARTED", gameId: gameRef.id };
    tx.update(ref, { status: "STARTED", gameId: gameRef.id }); mirror(tx, id, next);
    return { id, gameId: gameRef.id };
  });
}

export async function closeGameInvite(req: ApiRequest) {
  const uid = uidOf(req), id = idOf(req.data.id);
  return db.runTransaction(async tx => {
    const ref = lobbyRef(id), snap = await tx.get(ref), lobby = snap.data();
    if (!lobby || !(lobby.members as string[]).includes(uid)) throw new ApiError("permission-denied", "Not your invitation.");
    if (lobby.status !== "OPEN" || Number(lobby.expiresAt) < Date.now()) {
      tx.delete(inboxRef(uid, id)); return { closed: true };
    }
    if (uid !== lobby.hostUid) throw new ApiError("permission-denied", "Only the host can cancel the lobby.");
    tx.update(ref, { status: "CANCELLED" }); mirror(tx, id, { ...lobby, status: "CANCELLED" });
    return { closed: true };
  });
}
