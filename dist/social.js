import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { getAuth } from "firebase-admin/auth";
import "./firebase.js";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { ApiError as HttpsError } from "./errors.js";
import { canFinalizeQuickMatchCountdown, guessWasAlreadyUsed, selectMatchWinnerUid, shouldStartQuickMatchCountdown, } from "./matchTransitions.js";
const db = getFirestore();
const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const USERNAME_PATTERN = /^[a-z0-9_]{3,16}$/;
const USERNAME_COOLDOWN_FREE_MS = 90 * 24 * 60 * 60 * 1000;
const USERNAME_COOLDOWN_PLUS_MS = 7 * 24 * 60 * 60 * 1000;
const OLD_HANDLE_HOLD_MS = 14 * 24 * 60 * 60 * 1000;
const VALID_TIMERS = new Set([60, 120, 300]);
const MAX_PARTICIPANTS = 8;
const INVITE_WINDOW_MS = 10 * 60 * 1000;
const INVITE_PAIR_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_INVITES_PER_WINDOW = 12;
const MAX_INVITES_PER_FRIEND_PER_DAY = 3;
const INVITE_COOLDOWN_MS = 60 * 1000;
const INVITE_EXPIRY_MS = 24 * 60 * 60 * 1000;
const QUICK_MATCH_WAIT_MS = 10 * 60 * 1000;
const QUICK_MATCH_MAX_WAITERS = 80;
const RESERVED_USERNAMES = new Set([
    "admin", "administrator", "support", "moderator", "mod", "staff", "official",
    "glyph", "glyphplus", "system", "help", "leaderboard", "null", "undefined",
]);
const PROFANE_USERNAMES = new Set([
    "ass", "asshole", "bastard", "bitch", "bollocks", "crap", "cunt", "dick", "dickhead",
    "fag", "faggot", "fuck", "fucker", "fucking", "motherfucker", "nigger", "nigga",
    "piss", "shit", "shitty", "slut", "whore",
]);
const ANSWERS = readWords("glyph-answers.bin");
const ANSWER_LIST = [...ANSWERS];
const ACCEPTED_GUESSES = readWords("glyph-guesses.bin");
if (ANSWER_LIST.length === 0 || ACCEPTED_GUESSES.size === 0) {
    throw new Error("Glyph word list assets could not be loaded.");
}
function readWords(file) {
    const projectAsset = join(process.cwd(), "assets", file);
    const moduleAsset = join(moduleDirectory, "assets", file);
    const bytes = readFileSync(existsSync(projectAsset) ? projectAsset : moduleAsset);
    return new Set(gunzipSync(bytes).toString("utf8").split(/\r?\n/)
        .map((word) => word.trim().toLowerCase())
        .filter((word) => /^[a-z]{5}$/.test(word)));
}
function requireUid(request) {
    const uid = request.auth?.uid;
    if (!uid)
        throw new HttpsError("unauthenticated", "Sign in to use Glyph social features.");
    return uid;
}
function isValidDocId(value, maxLength = 128) {
    return typeof value === "string"
        && value.length > 0
        && value.length <= maxLength
        && value !== "."
        && value !== ".."
        && !value.includes("/")
        && !value.includes("\\")
        && !/\s/.test(value)
        && !/^__.*__$/.test(value);
}
function stringField(data, field, maxLength = 128) {
    const value = data?.[field];
    if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
        throw new HttpsError("invalid-argument", `The ${field} value is invalid.`);
    }
    return value;
}
function idField(data, field, maxLength = 128) {
    const value = data?.[field];
    if (!isValidDocId(value, maxLength)) {
        throw new HttpsError("invalid-argument", `The ${field} value is invalid.`);
    }
    return value;
}
function usernameKey(value) {
    if (typeof value !== "string")
        throw new HttpsError("invalid-argument", "Choose a username.");
    const key = value.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(key)) {
        throw new HttpsError("invalid-argument", "Use 3–16 letters, numbers, or underscores.");
    }
    const handleParts = key.split(/_+/);
    const reservedToken = handleParts.some((part) => RESERVED_USERNAMES.has(part.replace(/[0-9]+$/, "")));
    const profaneToken = handleParts.some((part) => PROFANE_USERNAMES.has(part.replace(/[0-9]+$/, "")));
    if (RESERVED_USERNAMES.has(key) || reservedToken || profaneToken) {
        throw new HttpsError("invalid-argument", "That username is not available.");
    }
    return key;
}
function userRef(uid) { return db.collection("users").doc(uid); }
function publicRef(uid) { return db.collection("publicProfiles").doc(uid); }
function friendsRef(uid) { return userRef(uid).collection("friends"); }
function requestsRef(uid) { return userRef(uid).collection("friendRequests"); }
function inboxRef(uid) { return userRef(uid).collection("inbox"); }
function blocksRef(uid) { return userRef(uid).collection("blocks"); }
function matchRef(id) { return db.collection("matches").doc(id); }
function quickMatchTicketRef(uid) { return db.collection("quickMatchTickets").doc(uid); }
function quickMatchQueueRef(key) { return db.collection("quickMatchQueues").doc(key); }
function invitationLimitRef(uid) { return db.collection("socialInvitationLimits").doc(uid); }
function playerRef(matchId, round, uid) {
    return matchRef(matchId).collection("rounds").doc(String(round)).collection("players").doc(uid);
}
function privateRoundRef(matchId, round) {
    return matchRef(matchId).collection("private").doc(`round_${round}`);
}
function randomAnswer() { return ANSWER_LIST[randomInt(ANSWER_LIST.length)]; }
function millis(value) {
    if (value instanceof Timestamp)
        return value.toMillis();
    if (typeof value === "number")
        return value;
    return 0;
}
async function profileUsername(uid) {
    const profile = await publicRef(uid).get();
    const publicName = profile.get("username");
    const privateProfile = typeof publicName === "string" ? null : await userRef(uid).get();
    const name = typeof publicName === "string" ? publicName : privateProfile?.get("username");
    if (typeof name !== "string")
        throw new HttpsError("failed-precondition", "Set your Glyph username first.");
    return name;
}
async function checkFriendship(a, b) {
    const [ab, ba] = await Promise.all([friendsRef(a).doc(b).get(), friendsRef(b).doc(a).get()]);
    if (!ab.exists || !ba.exists)
        throw new HttpsError("failed-precondition", "Add this player as a friend first.");
}
/** Enforces account and per-friend invite limits inside the same transaction as the invite. */
async function reserveInvitationLimits(tx, senderUid, recipientUids, now) {
    const uniqueRecipients = [...new Set(recipientUids)];
    const accountRef = invitationLimitRef(senderUid);
    const pairRefs = uniqueRecipients.map((recipientUid) => accountRef.collection("recipients").doc(recipientUid));
    const [accountSnap, ...pairSnaps] = await Promise.all([accountRef, ...pairRefs].map((ref) => tx.get(ref)));
    const windowStart = Number(accountSnap.get("windowStartMillis") ?? 0);
    const activeWindow = windowStart > 0 && now - windowStart < INVITE_WINDOW_MS;
    const sentInWindow = activeWindow ? Number(accountSnap.get("sentInWindow") ?? 0) : 0;
    if (sentInWindow + uniqueRecipients.length > MAX_INVITES_PER_WINDOW) {
        throw new HttpsError("resource-exhausted", "You've sent several invitations. Please try again in a few minutes.");
    }
    for (const [index, snapshot] of pairSnaps.entries()) {
        const pairWindowStart = Number(snapshot.get("windowStartMillis") ?? 0);
        const inPairWindow = pairWindowStart > 0 && now - pairWindowStart < INVITE_PAIR_WINDOW_MS;
        const sentToRecipient = inPairWindow ? Number(snapshot.get("sentInWindow") ?? 0) : 0;
        const lastSentAt = Number(snapshot.get("lastSentAtMillis") ?? 0);
        if (lastSentAt > 0 && now - lastSentAt < INVITE_COOLDOWN_MS) {
            throw new HttpsError("resource-exhausted", "Give your friend a moment before sending another invitation.");
        }
        if (sentToRecipient >= MAX_INVITES_PER_FRIEND_PER_DAY) {
            throw new HttpsError("resource-exhausted", "You've reached today's invitation limit for this friend.");
        }
        const pairWindow = inPairWindow ? pairWindowStart : now;
        tx.set(pairRefs[index], {
            windowStartMillis: pairWindow,
            sentInWindow: sentToRecipient + 1,
            lastSentAtMillis: now,
        });
    }
    const nextWindowStart = activeWindow ? windowStart : now;
    tx.set(accountRef, {
        windowStartMillis: nextWindowStart,
        sentInWindow: sentInWindow + uniqueRecipients.length,
        updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
}
function isPlusActive(profile, now) {
    const premium = profile?.premium;
    return premium?.active === true && millis(premium.expiresAtMillis) > now;
}
/** Claims a unique handle and enforces the active plan's username-change window on the server. */
export async function changeGlyphUsername(request) {
    const uid = requireUid(request);
    const key = usernameKey(request.data?.username);
    const now = Date.now();
    const profileRef = userRef(uid);
    const newClaimRef = db.collection("usernames").doc(key);
    let oldKey = "";
    await db.runTransaction(async (tx) => {
        const profileSnap = await tx.get(profileRef);
        const profile = profileSnap.data() ?? {};
        oldKey = typeof profile.usernameKey === "string" ? profile.usernameKey : "";
        if (oldKey === key)
            return;
        const claimSnap = await tx.get(newClaimRef);
        const oldClaimRef = oldKey ? db.collection("usernames").doc(oldKey) : null;
        const oldClaim = oldClaimRef && oldKey !== key ? await tx.get(oldClaimRef) : null;
        const claimUid = claimSnap.get("uid");
        const reservedUntil = millis(claimSnap.get("reservedUntilMillis"));
        if (claimSnap.exists && claimUid !== uid) {
            const isHeldOldHandle = reservedUntil > 0;
            const claimOwnerSnap = typeof claimUid === "string" ? await tx.get(userRef(claimUid)) : null;
            const activelyOwned = !isHeldOldHandle || claimOwnerSnap?.get("usernameKey") === key;
            if (activelyOwned || reservedUntil > now) {
                throw new HttpsError("already-exists", "That username is already taken.");
            }
        }
        const lastChangedAt = millis(profile.usernameChangedAtMillis);
        if (oldKey && lastChangedAt > 0) {
            const cooldown = isPlusActive(profile, now) ? USERNAME_COOLDOWN_PLUS_MS : USERNAME_COOLDOWN_FREE_MS;
            const eligibleAt = lastChangedAt + cooldown;
            if (eligibleAt > now) {
                const days = Math.ceil((eligibleAt - now) / (24 * 60 * 60 * 1000));
                throw new HttpsError("failed-precondition", `You can change your username again in ${days} day${days === 1 ? "" : "s"}.`);
            }
        }
        tx.set(newClaimRef, {
            uid,
            username: key,
            reservedUntilMillis: 0,
            updatedAt: FieldValue.serverTimestamp(),
        });
        if (oldClaimRef && oldKey !== key && oldClaim?.get("uid") === uid) {
            tx.set(oldClaimRef, {
                uid,
                username: oldKey,
                reservedUntilMillis: now + OLD_HANDLE_HOLD_MS,
                updatedAt: FieldValue.serverTimestamp(),
            });
        }
        tx.set(profileRef, {
            username: key,
            usernameKey: key,
            usernameChangedAtMillis: now,
            updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        tx.set(publicRef(uid), { uid, username: key, usernameKey: key, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    });
    const profileAfterChange = (await userRef(uid).get()).data() ?? {};
    if (typeof profileAfterChange.username === "string") {
        await publicRef(uid).set({
            uid,
            username: profileAfterChange.username,
            usernameKey: profileAfterChange.usernameKey ?? profileAfterChange.username,
            updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
    }
    if (oldKey !== key) {
        const friends = await friendsRef(uid).get();
        for (let i = 0; i < friends.docs.length; i += 400) {
            const batch = db.batch();
            friends.docs.slice(i, i + 400).forEach((friend) => {
                batch.set(friendsRef(friend.id).doc(uid), { username: key, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            });
            await batch.commit();
        }
    }
    const cooldown = isPlusActive(profileAfterChange, Date.now()) ? USERNAME_COOLDOWN_PLUS_MS : USERNAME_COOLDOWN_FREE_MS;
    const changedAt = millis(profileAfterChange.usernameChangedAtMillis);
    const eligibleAt = changedAt ? changedAt + cooldown : Date.now();
    return { username: profileAfterChange.username ?? key, usernameChangedAtMillis: changedAt, nextChangeAtMillis: eligibleAt };
}
/** Sync a trusted Google provider photo URL to the public profile projection. */
export async function syncPublicProfilePhoto(request) {
    const uid = requireUid(request);
    const firebaseUser = await getAuth().getUser(uid);
    let photoUrl = null;
    if (firebaseUser.photoURL) {
        try {
            const candidate = new URL(firebaseUser.photoURL);
            if (candidate.protocol === "https:" && candidate.hostname.endsWith(".googleusercontent.com")) {
                photoUrl = candidate.toString();
            }
        }
        catch {
            // Keep the initials fallback for malformed provider photo URLs.
        }
    }
    await publicRef(uid).set({
        uid,
        photoUrl: photoUrl ?? FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { photoUrl };
}
/** Searches by exact normalized handle and creates a one-way incoming request. */
export async function sendFriendRequest(request) {
    const uid = requireUid(request);
    const key = usernameKey(request.data?.username);
    const claim = await db.collection("usernames").doc(key).get();
    const target = claim.get("uid");
    if (!claim.exists || typeof target !== "string" || millis(claim.get("reservedUntilMillis")) > Date.now()) {
        throw new HttpsError("not-found", "No player uses that username.");
    }
    const currentProfile = await userRef(target).get();
    if (currentProfile.get("usernameKey") !== key)
        throw new HttpsError("not-found", "No player uses that username.");
    if (target === uid)
        throw new HttpsError("invalid-argument", "You cannot add yourself.");
    const [fromBlock, toBlock, existingFriend, senderName] = await Promise.all([
        blocksRef(uid).doc(target).get(), blocksRef(target).doc(uid).get(),
        friendsRef(uid).doc(target).get(), profileUsername(uid),
    ]);
    if (fromBlock.exists || toBlock.exists)
        throw new HttpsError("permission-denied", "A block prevents this request.");
    if (existingFriend.exists)
        throw new HttpsError("already-exists", "You are already friends.");
    const requestRef = requestsRef(target).doc(uid);
    const inboxDocument = inboxRef(target).doc(`friend_${uid}`);
    await db.runTransaction(async (tx) => {
        const pending = await tx.get(requestRef);
        if (pending.exists)
            throw new HttpsError("already-exists", "A friend request is already pending.");
        await reserveInvitationLimits(tx, uid, [target], Date.now());
        tx.set(requestRef, { uid, username: senderName, createdAt: FieldValue.serverTimestamp(), status: "PENDING" });
        tx.set(inboxDocument, {
            id: `friend_${uid}`, kind: "FRIEND_REQUEST", fromUid: uid, fromUsername: senderName,
            createdAt: FieldValue.serverTimestamp(), status: "PENDING",
        });
    });
    return { sent: true };
}
export async function respondFriendRequest(request) {
    const uid = requireUid(request);
    const senderUid = idField(request.data, "senderUid");
    if (senderUid === uid)
        throw new HttpsError("invalid-argument", "Invalid friend request.");
    const accept = request.data?.accept === true;
    const senderRef = requestsRef(uid).doc(senderUid);
    const recipientRef = requestsRef(senderUid).doc(uid);
    const [myName, senderName] = accept
        ? await Promise.all([profileUsername(uid), profileUsername(senderUid)])
        : ["", ""];
    await db.runTransaction(async (tx) => {
        const [incoming, mineBlocked, senderBlocked] = await Promise.all([
            tx.get(senderRef), tx.get(blocksRef(uid).doc(senderUid)), tx.get(blocksRef(senderUid).doc(uid)),
        ]);
        if (!incoming.exists)
            throw new HttpsError("not-found", "This friend request is no longer available.");
        if (accept && (mineBlocked.exists || senderBlocked.exists))
            throw new HttpsError("permission-denied", "A block prevents this request.");
        if (accept) {
            const now = FieldValue.serverTimestamp();
            tx.set(friendsRef(uid).doc(senderUid), { uid: senderUid, username: senderName, createdAt: now, updatedAt: now });
            tx.set(friendsRef(senderUid).doc(uid), { uid, username: myName, createdAt: now, updatedAt: now });
        }
        tx.delete(senderRef);
        tx.delete(inboxRef(uid).doc(`friend_${senderUid}`));
        tx.delete(recipientRef);
        tx.delete(inboxRef(senderUid).doc(`friend_${uid}`));
    });
    return { accepted: accept };
}
export async function removeFriend(request) {
    const uid = requireUid(request);
    const otherUid = idField(request.data, "friendUid");
    if (otherUid === uid)
        throw new HttpsError("invalid-argument", "Invalid friend.");
    const batch = db.batch();
    batch.delete(friendsRef(uid).doc(otherUid));
    batch.delete(friendsRef(otherUid).doc(uid));
    await batch.commit();
    return { removed: true };
}
export async function blockPlayer(request) {
    const uid = requireUid(request);
    const otherUid = idField(request.data, "targetUid");
    if (otherUid === uid)
        throw new HttpsError("invalid-argument", "You cannot block yourself.");
    const batch = db.batch();
    batch.set(blocksRef(uid).doc(otherUid), { uid: otherUid, createdAt: FieldValue.serverTimestamp() });
    batch.delete(friendsRef(uid).doc(otherUid));
    batch.delete(friendsRef(otherUid).doc(uid));
    batch.delete(requestsRef(uid).doc(otherUid));
    batch.delete(requestsRef(otherUid).doc(uid));
    batch.delete(inboxRef(uid).doc(`friend_${otherUid}`));
    batch.delete(inboxRef(otherUid).doc(`friend_${uid}`));
    await batch.commit();
    return { blocked: true };
}
export async function getBlockedPlayers(request) {
    const uid = requireUid(request);
    const blocked = await blocksRef(uid).get();
    const blockedUids = blocked.docs.map((document) => document.id).filter((blockedUid) => blockedUid !== uid);
    const profiles = blockedUids.length > 0
        ? await db.getAll(...blockedUids.map((blockedUid) => publicRef(blockedUid)))
        : [];
    return {
        players: blockedUids.map((blockedUid, index) => ({
            uid: blockedUid,
            username: typeof profiles[index]?.get("username") === "string"
                ? profiles[index].get("username")
                : "Glyph player",
        })),
    };
}
export async function unblockPlayer(request) {
    const uid = requireUid(request);
    const targetUid = idField(request.data, "targetUid");
    if (targetUid === uid)
        throw new HttpsError("invalid-argument", "Invalid blocked player.");
    await blocksRef(uid).doc(targetUid).delete();
    return { unblocked: true };
}
export async function setGlyphPresence(request) {
    const uid = requireUid(request);
    const state = request.data?.state;
    if (state !== "ONLINE" && state !== "OFFLINE" && state !== "IN_MATCH") {
        throw new HttpsError("invalid-argument", "Presence state is invalid.");
    }
    const profile = await userRef(uid).get();
    const profileData = profile.data() ?? {};
    await Promise.all([
        db.collection("presence").doc(uid).set({ uid, state, lastSeenMillis: Date.now(), updatedAt: FieldValue.serverTimestamp() }, { merge: true }),
        typeof profileData.username === "string" ? publicRef(uid).set({
            uid, username: profileData.username, usernameKey: profileData.usernameKey ?? profileData.username,
            duelRating: profileData.duelRating ?? 1000, updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true }) : Promise.resolve(),
    ]);
    return { state };
}
function member(uid, username, joined, ready) {
    return { uid, username, joined, ready, active: true, roundWins: 0, points: 0, solveTimesMs: [] };
}
function matchPayload(id, type, ranked, timerSeconds, hostUid, members, status) {
    return {
        id, type, ranked, custom: !ranked, timerSeconds, hostUid,
        participantUids: members.map((m) => m.uid),
        members: Object.fromEntries(members.map((m) => [m.uid, m])),
        status, currentRound: 0, maxRounds: type === "DUEL" ? 1 : 5, roundSummaries: [],
        createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
}
function maxRoundsFor(match) {
    // Keep duels single round even when an older deployed match document says five.
    if (match.type === "DUEL")
        return 1;
    const configured = Number(match.maxRounds);
    return Number.isInteger(configured) && configured > 0 ? configured : 5;
}
/** Creates an unranked custom lobby and sends invitations to accepted friends. */
export async function createCustomLobby(request) {
    const uid = requireUid(request);
    const timerSeconds = Number(request.data?.timerSeconds);
    const invitees = Array.isArray(request.data?.friendUids) ? request.data.friendUids : [];
    if (!VALID_TIMERS.has(timerSeconds))
        throw new HttpsError("invalid-argument", "Choose a 1, 2, or 5 minute timer.");
    if (invitees.length < 1 || invitees.length > MAX_PARTICIPANTS - 1 || invitees.some((x) => !isValidDocId(x) || x === uid)) {
        throw new HttpsError("invalid-argument", "Invite at least one friend, up to seven.");
    }
    const uniqueInvitees = [...new Set(invitees)];
    if (uniqueInvitees.length !== invitees.length)
        throw new HttpsError("invalid-argument", "Each friend can only be invited once.");
    await Promise.all(uniqueInvitees.map((friendUid) => checkFriendship(uid, friendUid)));
    const [hostName, ...friendNames] = await Promise.all([uid, ...uniqueInvitees].map(profileUsername));
    const members = [member(uid, hostName, true, true), ...uniqueInvitees.map((friendUid, i) => member(friendUid, friendNames[i], false, false))];
    const ref = db.collection("matches").doc();
    const now = Date.now();
    await db.runTransaction(async (tx) => {
        await reserveInvitationLimits(tx, uid, uniqueInvitees, now);
        tx.set(ref, matchPayload(ref.id, "LOBBY", false, timerSeconds, uid, members, "WAITING"));
        uniqueInvitees.forEach((friendUid) => tx.set(inboxRef(friendUid).doc(`lobby_${ref.id}`), {
            id: `lobby_${ref.id}`, kind: "LOBBY_INVITE", matchId: ref.id,
            fromUid: uid, fromUsername: hostName, timerSeconds, expiresAtMillis: now + INVITE_EXPIRY_MS,
            createdAt: FieldValue.serverTimestamp(), status: "PENDING",
        }));
    });
    return { matchId: ref.id };
}
export async function sendDuelChallenge(request) {
    const uid = requireUid(request);
    const targetUid = idField(request.data, "friendUid");
    if (targetUid === uid)
        throw new HttpsError("invalid-argument", "You cannot challenge yourself.");
    const timerSeconds = Number(request.data?.timerSeconds);
    const ranked = request.data?.ranked === true;
    if (!VALID_TIMERS.has(timerSeconds))
        throw new HttpsError("invalid-argument", "Choose a 1, 2, or 5 minute timer.");
    await checkFriendship(uid, targetUid);
    const [fromBlock, toBlock, challengerName] = await Promise.all([
        blocksRef(uid).doc(targetUid).get(), blocksRef(targetUid).doc(uid).get(), profileUsername(uid),
    ]);
    if (fromBlock.exists || toBlock.exists)
        throw new HttpsError("permission-denied", "A block prevents this challenge.");
    const challenge = db.collection("duelChallenges").doc(`${uid}_${targetUid}`);
    const now = Date.now();
    await db.runTransaction(async (tx) => {
        const existing = await tx.get(challenge);
        if (existing.exists && existing.get("status") === "PENDING" && millis(existing.get("expiresAtMillis")) > now) {
            throw new HttpsError("already-exists", "A duel invitation is already waiting for this friend.");
        }
        await reserveInvitationLimits(tx, uid, [targetUid], now);
        tx.set(challenge, {
            id: challenge.id, challengerUid: uid, challengedUid: targetUid,
            challengerUsername: challengerName, timerSeconds, ranked, status: "PENDING",
            createdAt: FieldValue.serverTimestamp(), expiresAtMillis: now + INVITE_EXPIRY_MS,
        });
        tx.set(inboxRef(targetUid).doc(`duel_${challenge.id}`), {
            id: `duel_${challenge.id}`, kind: "DUEL_CHALLENGE", challengeId: challenge.id,
            fromUid: uid, fromUsername: challengerName, timerSeconds, ranked,
            expiresAtMillis: now + INVITE_EXPIRY_MS, createdAt: FieldValue.serverTimestamp(), status: "PENDING",
        });
    });
    return { challengeId: challenge.id };
}
function quickMatchKey(ranked, timerSeconds) {
    return `${ranked ? "ranked" : "custom"}_${timerSeconds}`;
}
/**
 * Joins an authenticated player to a single transaction-serialized queue. The queue is
 * partitioned by ranked/custom stakes and timer so players only meet opponents who agreed
 * to the same match conditions. Both tickets and the duel are committed atomically.
 */
export async function startQuickMatch(request) {
    const uid = requireUid(request);
    const ranked = request.data?.ranked === true;
    const timerSeconds = Number(request.data?.timerSeconds);
    if (!VALID_TIMERS.has(timerSeconds))
        throw new HttpsError("invalid-argument", "Choose a 1, 2, or 5 minute timer.");
    const username = await profileUsername(uid);
    const key = quickMatchKey(ranked, timerSeconds);
    const ticketRef = quickMatchTicketRef(uid);
    const queueRef = quickMatchQueueRef(key);
    const newMatchRef = db.collection("matches").doc();
    const now = Date.now();
    let response = { status: "WAITING" };
    await db.runTransaction(async (tx) => {
        const ticketSnap = await tx.get(ticketRef);
        const ticket = ticketSnap.data();
        if (ticket?.status === "WAITING" && ticket.queueKey === key && millis(ticket.expiresAtMillis) > now) {
            response = { status: "WAITING" };
            return;
        }
        if (ticket?.status === "WAITING" && millis(ticket.expiresAtMillis) > now) {
            throw new HttpsError("failed-precondition", "Cancel your current matchmaking search before changing its settings.");
        }
        if (ticket?.status === "MATCHED" && typeof ticket.matchId === "string") {
            const previousMatch = await tx.get(matchRef(ticket.matchId));
            if (previousMatch.exists && !["COMPLETE", "CANCELLED"].includes(String(previousMatch.get("status")))) {
                response = { status: "MATCHED", matchId: ticket.matchId };
                return;
            }
        }
        const queueSnap = await tx.get(queueRef);
        const waiters = (Array.isArray(queueSnap.get("waiting")) ? queueSnap.get("waiting") : []);
        const available = waiters.filter((entry) => entry.uid !== uid && entry.expiresAtMillis > now);
        let opponent;
        for (const candidate of available) {
            const [blockedByCurrent, blockedByCandidate] = await Promise.all([
                tx.get(blocksRef(uid).doc(candidate.uid)),
                tx.get(blocksRef(candidate.uid).doc(uid)),
            ]);
            if (!blockedByCurrent.exists && !blockedByCandidate.exists) {
                opponent = candidate;
                break;
            }
        }
        if (opponent) {
            const members = [member(uid, username, true, false), member(opponent.uid, opponent.username, true, false)];
            tx.set(newMatchRef, {
                ...matchPayload(newMatchRef.id, "DUEL", ranked, timerSeconds, uid, members, "WAITING"),
                quickMatch: (request.apiVersion ?? 1) >= 2,
                quickMatchApiVersion: request.apiVersion ?? 1,
            });
            for (const player of members) {
                tx.set(inboxRef(player.uid).doc(`duel_match_${newMatchRef.id}`), {
                    id: `duel_match_${newMatchRef.id}`, kind: "MATCH_READY", matchId: newMatchRef.id,
                    fromUid: player.uid === uid ? opponent.uid : uid,
                    fromUsername: player.uid === uid ? opponent.username : username,
                    timerSeconds, ranked, createdAt: FieldValue.serverTimestamp(), status: "PENDING",
                });
                tx.set(quickMatchTicketRef(player.uid), {
                    uid: player.uid, status: "MATCHED", matchId: newMatchRef.id, queueKey: key,
                    ranked, timerSeconds, updatedAt: FieldValue.serverTimestamp(), expiresAtMillis: now + QUICK_MATCH_WAIT_MS,
                });
            }
            tx.set(queueRef, {
                key, waiting: waiters.filter((entry) => entry.uid !== opponent.uid && entry.uid !== uid && entry.expiresAtMillis > now),
                updatedAt: FieldValue.serverTimestamp(),
            });
            response = { status: "MATCHED", matchId: newMatchRef.id };
            return;
        }
        const remaining = waiters.filter((entry) => entry.uid !== uid && entry.expiresAtMillis > now);
        if (remaining.length >= QUICK_MATCH_MAX_WAITERS) {
            throw new HttpsError("resource-exhausted", "The matchmaking queue is busy. Please try again shortly.");
        }
        remaining.push({ uid, username, queuedAtMillis: now, expiresAtMillis: now + QUICK_MATCH_WAIT_MS });
        tx.set(queueRef, { key, waiting: remaining, updatedAt: FieldValue.serverTimestamp() });
        tx.set(ticketRef, {
            uid, status: "WAITING", queueKey: key, ranked, timerSeconds,
            queuedAtMillis: now, expiresAtMillis: now + QUICK_MATCH_WAIT_MS, updatedAt: FieldValue.serverTimestamp(),
        });
        response = { status: "WAITING" };
    });
    return response;
}
export async function getQuickMatchStatus(request) {
    const uid = requireUid(request);
    const ticket = await quickMatchTicketRef(uid).get();
    if (!ticket.exists)
        return { status: "IDLE" };
    const data = ticket.data();
    if (data.status === "WAITING" && millis(data.expiresAtMillis) <= Date.now())
        return { status: "EXPIRED" };
    return { status: String(data.status ?? "IDLE"), matchId: typeof data.matchId === "string" ? data.matchId : null };
}
export async function cancelQuickMatch(request) {
    const uid = requireUid(request);
    const ticketRef = quickMatchTicketRef(uid);
    let response = { status: "IDLE" };
    await db.runTransaction(async (tx) => {
        const ticketSnap = await tx.get(ticketRef);
        if (!ticketSnap.exists)
            return;
        const ticket = ticketSnap.data();
        if (ticket.status !== "WAITING" || typeof ticket.queueKey !== "string") {
            response = {
                status: String(ticket.status ?? "IDLE"),
                ...(typeof ticket.matchId === "string" ? { matchId: ticket.matchId } : {}),
            };
            return;
        }
        const queueRef = quickMatchQueueRef(ticket.queueKey);
        const queueSnap = await tx.get(queueRef);
        const waiters = (Array.isArray(queueSnap.get("waiting")) ? queueSnap.get("waiting") : []);
        tx.set(queueRef, {
            key: ticket.queueKey,
            waiting: waiters.filter((entry) => entry.uid !== uid),
            updatedAt: FieldValue.serverTimestamp(),
        });
        tx.set(ticketRef, { ...ticket, status: "CANCELLED", updatedAt: FieldValue.serverTimestamp() });
        response = { status: "CANCELLED" };
    });
    return response;
}
export async function respondDuelChallenge(request) {
    const uid = requireUid(request);
    const challengeId = idField(request.data, "challengeId");
    const accept = request.data?.accept === true;
    const ref = db.collection("duelChallenges").doc(challengeId);
    const challengedName = accept ? await profileUsername(uid) : "";
    const match = db.collection("matches").doc();
    let challengerUid = "";
    let resultMatchId = null;
    let expired = false;
    const now = Date.now();
    await db.runTransaction(async (tx) => {
        const challengeSnap = await tx.get(ref);
        if (!challengeSnap.exists || challengeSnap.get("challengedUid") !== uid) {
            throw new HttpsError("not-found", "This duel challenge is no longer available.");
        }
        const data = challengeSnap.data();
        const status = data.status;
        if (accept && status === "ACCEPTED" && typeof data.matchId === "string") {
            resultMatchId = data.matchId;
            return;
        }
        if (!accept && status === "DECLINED")
            return;
        if (status !== "PENDING")
            throw new HttpsError("not-found", "This duel challenge is no longer available.");
        if (millis(data.expiresAtMillis) > 0 && millis(data.expiresAtMillis) <= now) {
            tx.update(ref, { status: "EXPIRED", respondedAt: FieldValue.serverTimestamp() });
            tx.delete(inboxRef(uid).doc(`duel_${challengeId}`));
            expired = true;
            return;
        }
        challengerUid = data.challengerUid;
        const [blockedA, blockedB] = await Promise.all([
            tx.get(blocksRef(uid).doc(challengerUid)), tx.get(blocksRef(challengerUid).doc(uid)),
        ]);
        if (accept && (blockedA.exists || blockedB.exists))
            throw new HttpsError("permission-denied", "A block prevents this challenge.");
        tx.update(ref, { status: accept ? "ACCEPTED" : "DECLINED", respondedAt: FieldValue.serverTimestamp(), matchId: accept ? match.id : null });
        tx.delete(inboxRef(uid).doc(`duel_${challengeId}`));
        if (accept) {
            resultMatchId = match.id;
            tx.set(match, matchPayload(match.id, "DUEL", data.ranked === true, data.timerSeconds, challengerUid, [member(challengerUid, data.challengerUsername, true, false), member(uid, challengedName, true, false)], "WAITING"));
            tx.set(inboxRef(challengerUid).doc(`duel_match_${match.id}`), {
                id: `duel_match_${match.id}`, kind: "MATCH_READY", matchId: match.id,
                fromUid: uid, fromUsername: challengedName, timerSeconds: data.timerSeconds, ranked: data.ranked === true,
                createdAt: FieldValue.serverTimestamp(), status: "PENDING",
            });
            tx.set(inboxRef(uid).doc(`duel_match_${match.id}`), {
                id: `duel_match_${match.id}`, kind: "MATCH_READY", matchId: match.id,
                fromUid: challengerUid, fromUsername: data.challengerUsername, timerSeconds: data.timerSeconds, ranked: data.ranked === true,
                createdAt: FieldValue.serverTimestamp(), status: "PENDING",
            });
        }
    });
    if (expired)
        throw new HttpsError("not-found", "This duel invitation has expired.");
    return { accepted: accept, matchId: accept ? resultMatchId : null };
}
export async function joinCustomMatch(request) {
    const uid = requireUid(request);
    const matchId = idField(request.data, "matchId");
    const ref = matchRef(matchId);
    const invitationRef = inboxRef(uid).doc(`lobby_${matchId}`);
    const name = await profileUsername(uid);
    const now = Date.now();
    let expired = false;
    await db.runTransaction(async (tx) => {
        const [matchSnap, invitationSnap] = await Promise.all([tx.get(ref), tx.get(invitationRef)]);
        if (!matchSnap.exists || matchSnap.get("type") !== "LOBBY") {
            throw new HttpsError("not-found", "This lobby invitation is no longer available.");
        }
        const members = (matchSnap.get("members") ?? {});
        const current = members[uid];
        if (!current)
            throw new HttpsError("permission-denied", "You are not invited to this lobby.");
        // Membership is authoritative. Inbox delivery can be delayed, dismissed or retried;
        // requiring its document here made a valid invitation fail on duplicate taps.
        if (current.joined) {
            tx.delete(invitationRef);
            return;
        }
        if (!current.active)
            throw new HttpsError("failed-precondition", "You declined this lobby invitation.");
        if (matchSnap.get("status") !== "WAITING") {
            throw new HttpsError("failed-precondition", "This lobby has already started.");
        }
        if (invitationSnap.exists && Number(invitationSnap.get("expiresAtMillis") ?? 0) > 0 &&
            Number(invitationSnap.get("expiresAtMillis")) <= now) {
            tx.delete(invitationRef);
            expired = true;
            return;
        }
        members[uid] = { ...current, username: name, joined: true, ready: false };
        tx.update(ref, { members, updatedAt: FieldValue.serverTimestamp() });
        tx.delete(invitationRef);
    });
    if (expired)
        throw new HttpsError("not-found", "This lobby invitation has expired.");
    return { joined: true };
}
export async function setMatchReady(request) {
    const uid = requireUid(request);
    const matchId = idField(request.data, "matchId");
    const ready = request.data?.ready === true;
    const ref = matchRef(matchId);
    const now = Date.now();
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.get("status") !== "WAITING")
            throw new HttpsError("failed-precondition", "The match is no longer waiting for players.");
        const members = (snap.get("members") ?? {});
        const current = members[uid];
        if (!current || !current.joined)
            throw new HttpsError("permission-denied", "Join the match before readying up.");
        members[uid] = { ...current, ready };
        const startCountdown = snap.get("quickMatchApiVersion") !== undefined && shouldStartQuickMatchCountdown(Number(snap.get("quickMatchApiVersion")), String(snap.get("status")), ready, members);
        tx.update(ref, {
            members,
            ...(startCountdown ? { status: "COUNTDOWN", countdownEndsAtMillis: now + 3_000 } : {}),
            updatedAt: FieldValue.serverTimestamp(),
        });
    });
    return { ready };
}
function startRoundOneInTx(tx, ref, matchId, players, timer, now) {
    const participatingMembers = Object.fromEntries(players.map((player) => [player.uid, player]));
    const round = 1;
    tx.update(ref, {
        status: "IN_PROGRESS",
        currentRound: round,
        members: participatingMembers,
        participantUids: players.map((player) => player.uid),
        currentRoundStartedAtMillis: now,
        deadlineAtMillis: now + timer * 1000,
        updatedAt: FieldValue.serverTimestamp(),
    });
    tx.set(privateRoundRef(matchId, round), { answer: randomAnswer(), startedAtMillis: now });
    tx.set(ref.collection("rounds").doc(String(round)), {
        number: round,
        winnerUid: null,
        pointsAwarded: {},
        guessesUsed: {},
        startedAtMillis: now,
        deadlineAtMillis: now + timer * 1000,
        status: "ACTIVE",
    });
}
async function syncPresenceAndClearMatchInvites(matchId, invitedUids, participantUids, markInMatch) {
    if (markInMatch && participantUids.length > 0) {
        await Promise.all(participantUids.map((playerUid) => db.collection("presence").doc(playerUid).set({ state: "IN_MATCH", updatedAt: FieldValue.serverTimestamp() }, { merge: true })));
    }
    const removedInvites = db.batch();
    const notJoinedUids = invitedUids.filter((playerUid) => !participantUids.includes(playerUid));
    notJoinedUids.forEach((playerUid) => removedInvites.delete(inboxRef(playerUid).doc(`lobby_${matchId}`)));
    invitedUids.forEach((playerUid) => removedInvites.delete(inboxRef(playerUid).doc(`duel_match_${matchId}`)));
    if (notJoinedUids.length > 0 || invitedUids.length > 0)
        await removedInvites.commit();
}
export async function startCustomMatch(request) {
    const uid = requireUid(request);
    const matchId = idField(request.data, "matchId");
    const ref = matchRef(matchId);
    const now = Date.now();
    let invitedUids = [];
    let participantUids = [];
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists)
            throw new HttpsError("not-found", "Match not found.");
        const status = String(snap.get("status"));
        const isQuickMatchCountdown = Number(snap.get("quickMatchApiVersion") ?? 1) >= 2 && status === "COUNTDOWN";
        const members = (snap.get("members") ?? {});
        if (status === "IN_PROGRESS") {
            if (!members[uid]?.joined || !members[uid]?.active)
                throw new HttpsError("permission-denied", "You are not an active player in this match.");
            return;
        }
        if (Number(snap.get("quickMatchApiVersion") ?? 1) >= 2 && status !== "COUNTDOWN") {
            throw new HttpsError("failed-precondition", "The quick match countdown has not started.");
        }
        if (!isQuickMatchCountdown && (snap.get("hostUid") !== uid || status !== "WAITING")) {
            throw new HttpsError("permission-denied", "Only the host can start a waiting match.");
        }
        if (isQuickMatchCountdown && (!members[uid]?.joined || !members[uid]?.active)) {
            throw new HttpsError("permission-denied", "You are not an active player in this match.");
        }
        if (isQuickMatchCountdown && now < Number(snap.get("countdownEndsAtMillis") ?? 0)) {
            throw new HttpsError("failed-precondition", "The match countdown is still running.");
        }
        if (!isQuickMatchCountdown && status !== "WAITING") {
            throw new HttpsError("failed-precondition", "The match is no longer waiting to start.");
        }
        invitedUids = Object.keys(members);
        const players = Object.values(members).filter((m) => m.joined && m.active);
        if (players.length < 2)
            throw new HttpsError("failed-precondition", "At least two players must join.");
        if (players.some((m) => !m.ready))
            throw new HttpsError("failed-precondition", "Everyone who joined must be ready.");
        participantUids = players.map((player) => player.uid);
        startRoundOneInTx(tx, ref, matchId, players, Number(snap.get("timerSeconds")), now);
    });
    if (participantUids.length === 0) {
        const activeMatch = await ref.get();
        participantUids = activeMatch.get("participantUids") ?? [];
    }
    await syncPresenceAndClearMatchInvites(matchId, invitedUids, participantUids, true);
    return { started: true };
}
function marks(answer, guess) {
    const result = Array(5).fill("ABSENT");
    const remaining = new Map();
    for (let i = 0; i < 5; i++) {
        if (guess[i] === answer[i])
            result[i] = "CORRECT";
        else
            remaining.set(answer[i], (remaining.get(answer[i]) ?? 0) + 1);
    }
    for (let i = 0; i < 5; i++) {
        if (result[i] === "CORRECT")
            continue;
        const count = remaining.get(guess[i]) ?? 0;
        if (count > 0) {
            result[i] = "PRESENT";
            remaining.set(guess[i], count - 1);
        }
    }
    return result;
}
function efficiencyBonus(guesses) {
    if (guesses <= 2)
        return 100;
    if (guesses === 3)
        return 75;
    if (guesses === 4)
        return 50;
    if (guesses === 5)
        return 25;
    return 10;
}
function closeRound(tx, matchId, match, winnerUid, guessesUsed, now, reason, solveMillis) {
    const roundNumber = Number(match.currentRound);
    const roundRef = matchRef(matchId).collection("rounds").doc(String(roundNumber));
    const summary = {
        number: roundNumber, winnerUid, guessesUsed,
        pointsAwarded: {}, reason, solveMillis,
    };
    const members = match.members;
    let pointsByUser = {};
    if (winnerUid && members[winnerUid]) {
        const guesses = guessesUsed[winnerUid] ?? 6;
        const total = Number(match.timerSeconds) * 1000;
        const remaining = Math.max(0, Number(match.deadlineAtMillis) - now);
        const hasSolved = reason === "SOLVED";
        const timeBonus = hasSolved ? Math.floor(150 * Math.min(1, remaining / total)) : 0;
        const earned = 250 + (hasSolved ? efficiencyBonus(guesses) + timeBonus : 0);
        members[winnerUid] = {
            ...members[winnerUid], roundWins: members[winnerUid].roundWins + 1,
            points: members[winnerUid].points + earned,
            solveTimesMs: hasSolved
                ? [...members[winnerUid].solveTimesMs, Math.max(0, now - Number(match.currentRoundStartedAtMillis))]
                : members[winnerUid].solveTimesMs,
        };
        pointsByUser = { [winnerUid]: earned };
        summary.pointsAwarded = pointsByUser;
        summary.solveMillis = hasSolved ? Math.max(0, now - Number(match.currentRoundStartedAtMillis)) : 0;
    }
    summary.pointsAwarded = pointsByUser;
    summary.completedAtMillis = now;
    const roundSummary = { ...summary };
    const existingSummaries = match.roundSummaries ?? [];
    const nextSummaries = [...existingSummaries.filter((r) => Number(r.number) !== roundNumber), summary];
    tx.set(roundRef, { ...roundSummary, status: "COMPLETE" });
    tx.update(matchRef(matchId), {
        status: "ROUND_COMPLETE", members,
        roundSummaries: nextSummaries,
        roundResolvedAtMillis: now, roundResolutionReason: reason,
        updatedAt: FieldValue.serverTimestamp(),
    });
    match.status = "ROUND_COMPLETE";
    match.members = members;
    match.roundSummaries = nextSummaries;
    match.roundResolvedAtMillis = now;
}
export async function submitMatchGuess(request) {
    const uid = requireUid(request);
    const matchId = idField(request.data, "matchId");
    const guess = stringField(request.data, "guess", 16).trim().toLowerCase();
    const requestId = request.data?.requestId;
    if (requestId !== undefined && (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))) {
        throw new HttpsError("invalid-argument", "The guess request ID is invalid.");
    }
    if (!/^[a-z]{5}$/.test(guess))
        throw new HttpsError("invalid-argument", "Enter a five-letter guess.");
    if (!ACCEPTED_GUESSES.has(guess) && !ANSWERS.has(guess))
        throw new HttpsError("invalid-argument", "Not in word list.");
    const now = Date.now();
    const ref = matchRef(matchId);
    let result = {};
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.get("status") !== "IN_PROGRESS")
            throw new HttpsError("failed-precondition", "This round is not active.");
        const match = snap.data();
        const members = match.members;
        if (!members[uid]?.joined || !members[uid]?.active)
            throw new HttpsError("permission-denied", "You are not an active player in this match.");
        if (now >= Number(match.deadlineAtMillis))
            throw new HttpsError("deadline-exceeded", "The round timer has expired.");
        const roundNumber = Number(match.currentRound);
        const currentRoundRef = ref.collection("rounds").doc(String(roundNumber));
        const userRoundRef = playerRef(matchId, roundNumber, uid);
        const secretRef = privateRoundRef(matchId, roundNumber);
        const [roundSnap, playerSnap, secretSnap] = await Promise.all([tx.get(currentRoundRef), tx.get(userRoundRef), tx.get(secretRef)]);
        if (!roundSnap.exists || roundSnap.get("status") !== "ACTIVE")
            throw new HttpsError("failed-precondition", "This round has already resolved.");
        const progress = playerSnap.data() ?? { guesses: [], failed: false, solved: false };
        const oldGuesses = Array.isArray(progress.guesses) ? progress.guesses : [];
        const oldMarks = Array.isArray(progress.guessMarks) ? progress.guessMarks : [];
        const requestIds = Array.isArray(progress.requestIds) ? progress.requestIds : [];
        if (typeof requestId === "string" && requestIds.includes(requestId)) {
            const index = requestIds.indexOf(requestId);
            const previousGuess = oldGuesses[index];
            const previousMarks = oldMarks[index] ?? [];
            const solved = previousGuess === String(secretSnap.get("answer"));
            result = { solved, failed: !solved && index === 5, marks: previousMarks, guessesUsed: index + 1 };
            return;
        }
        if (progress.failed || progress.solved)
            throw new HttpsError("failed-precondition", "You have no guesses left this round.");
        if (oldGuesses.length >= 6)
            throw new HttpsError("resource-exhausted", "You have used all six guesses.");
        if (guessWasAlreadyUsed(oldGuesses, guess))
            throw new HttpsError("already-exists", "You already tried that word this round.");
        if (!secretSnap.exists)
            throw new HttpsError("internal", "The round word is unavailable.");
        const answer = String(secretSnap.get("answer"));
        const guesses = [...oldGuesses, guess];
        const guessMarks = marks(answer, guess);
        const solved = guess === answer;
        const failed = !solved && guesses.length === 6;
        const usedBy = { ...(roundSnap.get("guessesUsed") ?? {}), [uid]: guesses.length };
        if (solved) {
            tx.set(userRoundRef, { guesses, guessMarks: [...oldMarks, guessMarks], requestIds: typeof requestId === "string" ? [...requestIds, requestId] : requestIds, solved, failed, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            closeRound(tx, matchId, match, uid, usedBy, now, "SOLVED", now - Number(match.currentRoundStartedAtMillis));
            result = { solved: true, marks: guessMarks, guessesUsed: guesses.length };
        }
        else {
            const otherActiveUids = match.participantUids.filter((playerUid) => playerUid !== uid && members[playerUid]?.joined && members[playerUid]?.active);
            const otherProgressDocs = await Promise.all(otherActiveUids.map((playerUid) => tx.get(playerRef(matchId, roundNumber, playerUid))));
            const allFailed = failed && otherProgressDocs.every((doc) => {
                const data = doc.data();
                return data?.failed === true || data?.solved === true;
            });
            tx.set(userRoundRef, { guesses, guessMarks: [...oldMarks, guessMarks], requestIds: typeof requestId === "string" ? [...requestIds, requestId] : requestIds, solved, failed, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            if (allFailed)
                closeRound(tx, matchId, match, null, usedBy, now, "NO_SOLVE", 0);
            else
                tx.update(currentRoundRef, { guessesUsed: usedBy });
            result = { solved: false, failed, marks: guessMarks, guessesUsed: guesses.length };
        }
    });
    return result;
}
async function saveMatchHistory(tx, matchId, match, winnerUid, now, userSnapshots, ratingAfter) {
    const uids = match.participantUids;
    const members = match.members;
    const ordered = uids.map((uid) => members[uid]).sort((a, b) => b.roundWins - a.roundWins);
    const score = ordered.map((m) => m.roundWins).join("–");
    uids.forEach((uid) => {
        const me = members[uid];
        const opponents = uids.filter((other) => other !== uid).map((other) => members[other].username);
        const outcome = winnerUid === null ? "DRAW" : winnerUid === uid ? "WIN" : "LOSS";
        tx.set(userRef(uid).collection("matchHistory").doc(matchId), {
            id: matchId,
            type: match.type,
            ranked: match.ranked === true,
            matchMode: match.ranked === true ? "RANKED" : "CUSTOM",
            timerSeconds: match.timerSeconds,
            outcome,
            roundScore: score,
            opponents,
            participantNames: uids.map((playerUid) => members[playerUid].username),
            participantUids: uids,
            pointsEarned: me.points + (winnerUid === uid ? 300 : 0),
            rounds: match.roundSummaries ?? [],
            completedAtMillis: now,
            ratingAfter: ratingAfter[uid] ?? userSnapshots[uids.indexOf(uid)]?.get("duelRating") ?? 1000,
        });
    });
}
function eloDelta(rating, opponent, expectedScore) {
    return Math.round(32 * (expectedScore - 1 / (1 + 10 ** ((opponent - rating) / 400))));
}
async function finalizeMatch(tx, matchId, match, now, forcedWinnerUid, userSnapshots) {
    const members = match.members;
    const uids = match.participantUids;
    const snapshots = userSnapshots ?? await Promise.all(uids.map((uid) => tx.get(userRef(uid))));
    const { winnerUid: computedWinnerUid } = selectMatchWinnerUid(uids, members);
    const winnerUid = forcedWinnerUid === undefined ? computedWinnerUid : forcedWinnerUid;
    const score = uids.map((uid) => members[uid].roundWins).join("–");
    const winner = winnerUid ? members[winnerUid] : null;
    if (winnerUid && winner) {
        members[winnerUid] = { ...winner, points: winner.points + 300 };
    }
    let ratingMap = {};
    if (match.type === "DUEL" && match.ranked === true && winnerUid && uids.length === 2) {
        const [left, right] = snapshots;
        const leftRating = Number(left.get("duelRating") ?? 1000);
        const rightRating = Number(right.get("duelRating") ?? 1000);
        const winnerIsLeft = winnerUid === uids[0];
        const leftDelta = eloDelta(leftRating, rightRating, winnerIsLeft ? 1 : 0);
        const rightDelta = eloDelta(rightRating, leftRating, winnerIsLeft ? 0 : 1);
        ratingMap = { [uids[0]]: leftRating + leftDelta, [uids[1]]: rightRating + rightDelta };
        tx.set(userRef(uids[0]), { duelRating: ratingMap[uids[0]] }, { merge: true });
        tx.set(userRef(uids[1]), { duelRating: ratingMap[uids[1]] }, { merge: true });
        tx.set(publicRef(uids[0]), { uid: uids[0], duelRating: ratingMap[uids[0]], updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        tx.set(publicRef(uids[1]), { uid: uids[1], duelRating: ratingMap[uids[1]], updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
    const matchRefDoc = matchRef(matchId);
    tx.update(matchRefDoc, {
        status: "COMPLETE", winnerUid, finalScore: score, members,
        matchCompletedAtMillis: now, updatedAt: FieldValue.serverTimestamp(),
    });
    await saveMatchHistory(tx, matchId, { ...match, members }, winnerUid, now, snapshots, ratingMap);
}
export async function expireMatchRound(request) {
    const uid = requireUid(request);
    const matchId = idField(request.data, "matchId");
    const now = Date.now();
    const ref = matchRef(matchId);
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.get("status") !== "IN_PROGRESS")
            return;
        const match = snap.data();
        if (!match.participantUids.includes(uid))
            throw new HttpsError("permission-denied", "You are not in this match.");
        if (now < Number(match.deadlineAtMillis))
            throw new HttpsError("failed-precondition", "The round timer is still running.");
        const roundNumber = Number(match.currentRound);
        const activeUids = match.participantUids.filter((playerUid) => match.members[playerUid]?.active);
        const docs = await Promise.all(activeUids.map((playerUid) => tx.get(playerRef(matchId, roundNumber, playerUid))));
        const used = Object.fromEntries(docs.map((doc) => [doc.id, Array.isArray(doc.get("guesses")) ? doc.get("guesses").length : 0]));
        closeRound(tx, matchId, match, null, used, now, "TIMEOUT", 0);
    });
    return { expired: true };
}
export async function leaveCustomMatch(request) {
    const uid = requireUid(request);
    const matchId = idField(request.data, "matchId");
    const now = Date.now();
    const ref = matchRef(matchId);
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists)
            return;
        const match = snap.data();
        const members = match.members;
        if (!members[uid])
            throw new HttpsError("permission-denied", "You are not in this match.");
        members[uid] = { ...members[uid], active: false, ready: false };
        if (match.status === "WAITING" || match.status === "COUNTDOWN") {
            const uids = match.participantUids;
            // Declining or leaving as an invitee must only remove that player. It must not
            // cancel a host's lobby while other invited friends are still deciding.
            if (match.hostUid === uid || match.type === "DUEL" || match.quickMatch === true) {
                tx.update(ref, { members, status: "CANCELLED", updatedAt: FieldValue.serverTimestamp() });
                uids.forEach((playerUid) => {
                    tx.delete(inboxRef(playerUid).doc(`lobby_${matchId}`));
                    tx.delete(inboxRef(playerUid).doc(`duel_match_${matchId}`));
                });
            }
            else {
                tx.update(ref, { members, updatedAt: FieldValue.serverTimestamp() });
                tx.delete(inboxRef(uid).doc(`lobby_${matchId}`));
                tx.delete(inboxRef(uid).doc(`duel_match_${matchId}`));
            }
            return;
        }
        if (match.status === "ROUND_COMPLETE") {
            const active = match.participantUids.filter((playerUid) => playerUid !== uid && members[playerUid]?.joined && members[playerUid]?.active);
            if (active.length <= 1) {
                const snapshots = await Promise.all(match.participantUids.map((playerUid) => tx.get(userRef(playerUid))));
                const updatedMatch = { ...match, members };
                await finalizeMatch(tx, matchId, updatedMatch, now, active[0] ?? null, snapshots);
            }
            else {
                tx.update(ref, { members, updatedAt: FieldValue.serverTimestamp() });
            }
            return;
        }
        if (match.status !== "IN_PROGRESS")
            return;
        const roundNumber = Number(match.currentRound);
        const activeUids = match.participantUids.filter((playerUid) => playerUid !== uid && members[playerUid]?.active);
        const currentPlayer = await tx.get(playerRef(matchId, roundNumber, uid));
        const guesses = Array.isArray(currentPlayer.get("guesses")) ? currentPlayer.get("guesses") : [];
        const otherProgressDocs = activeUids.length >= 1
            ? await Promise.all(activeUids.map((playerUid) => tx.get(playerRef(matchId, roundNumber, playerUid))))
            : [];
        const shouldFinalize = activeUids.length <= 1;
        const userSnapshots = shouldFinalize
            ? await Promise.all(match.participantUids.map((playerUid) => tx.get(userRef(playerUid))))
            : undefined;
        tx.set(playerRef(matchId, roundNumber, uid), { guesses, failed: true, solved: false, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        if (activeUids.length === 1) {
            const winnerUid = activeUids[0];
            const winnerProgress = otherProgressDocs[0];
            const guessesUsed = { [uid]: guesses.length, [winnerUid]: Array.isArray(winnerProgress?.get("guesses")) ? winnerProgress.get("guesses").length : 0 };
            const updatedMatch = { ...match, members };
            closeRound(tx, matchId, updatedMatch, winnerUid, guessesUsed, now, "FORFEIT", 0);
            await finalizeMatch(tx, matchId, updatedMatch, now, winnerUid, userSnapshots);
        }
        else if (activeUids.length === 0) {
            const updatedMatch = { ...match, members };
            closeRound(tx, matchId, updatedMatch, null, { [uid]: guesses.length }, now, "FORFEIT", 0);
            await finalizeMatch(tx, matchId, updatedMatch, now, null, userSnapshots);
        }
        else {
            const stillPlaying = otherProgressDocs.filter((doc) => doc.get("failed") !== true && doc.get("solved") !== true);
            if (stillPlaying.length === 0) {
                const guessesUsed = Object.fromEntries([
                    [uid, guesses.length],
                    ...otherProgressDocs.map((doc) => [doc.id, Array.isArray(doc.get("guesses")) ? doc.get("guesses").length : 0]),
                ]);
                const updatedMatch = { ...match, members };
                closeRound(tx, matchId, updatedMatch, null, guessesUsed, now, "NO_SOLVE", 0);
            }
            else {
                tx.update(ref, { members, updatedAt: FieldValue.serverTimestamp() });
            }
        }
    });
    await db.collection("presence").doc(uid).set({ state: "ONLINE", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { left: true };
}
/** Advances lobby rounds and finalizes a one-round duel or best-of-five lobby exactly once. */
export async function advanceMatchRound(request) {
    const uid = requireUid(request);
    const matchId = idField(request.data, "matchId");
    const now = Date.now();
    const ref = matchRef(matchId);
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists)
            throw new HttpsError("not-found", "Match not found.");
        const match = snap.data();
        if (!match.participantUids.includes(uid))
            throw new HttpsError("permission-denied", "You are not in this match.");
        if (match.status !== "ROUND_COMPLETE")
            return;
        if (now - Number(match.roundResolvedAtMillis ?? 0) < 1200)
            return;
        const members = match.members;
        const round = Number(match.currentRound);
        const firstToThree = Object.values(members).find((m) => m.roundWins >= 3)?.uid ?? null;
        const activeUids = match.participantUids.filter((playerUid) => members[playerUid]?.joined && members[playerUid]?.active);
        if (firstToThree) {
            await finalizeMatch(tx, matchId, match, now, firstToThree);
            return;
        }
        if (activeUids.length <= 1) {
            await finalizeMatch(tx, matchId, match, now, activeUids[0] ?? null);
            return;
        }
        if (round >= maxRoundsFor(match)) {
            await finalizeMatch(tx, matchId, match, now);
            return;
        }
        const nextRound = round + 1;
        const timer = Number(match.timerSeconds);
        tx.update(ref, {
            status: "IN_PROGRESS", currentRound: nextRound,
            currentRoundStartedAtMillis: now, deadlineAtMillis: now + timer * 1000,
            roundResolvedAtMillis: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp(),
        });
        tx.set(privateRoundRef(matchId, nextRound), { answer: randomAnswer(), startedAtMillis: now });
        tx.set(ref.collection("rounds").doc(String(nextRound)), {
            number: nextRound, winnerUid: null, pointsAwarded: {}, guessesUsed: {},
            startedAtMillis: now, deadlineAtMillis: now + timer * 1000, status: "ACTIVE",
        });
    });
    return { advanced: true };
}
/** Reconciles only matches visible to the signed-in player (used on active-client heartbeats). */
export async function reconcilePlayerMatches(request) {
    const uid = requireUid(request);
    const rawIds = request.data?.matchIds;
    if (!Array.isArray(rawIds) || rawIds.length > 20 || rawIds.some((id) => !isValidDocId(id))) {
        throw new HttpsError("invalid-argument", "The match list is invalid.");
    }
    const matchIds = [...new Set(rawIds)];
    const snapshots = await Promise.all(matchIds.map((id) => matchRef(id).get()));
    if (snapshots.some((match) => {
        if (!match.exists)
            return false;
        const participants = match.get("participantUids");
        return !Array.isArray(participants) || !participants.includes(uid);
    })) {
        throw new HttpsError("permission-denied", "You are not a participant in every requested match.");
    }
    await reconcileCustomMatches(matchIds);
    return { reconciled: snapshots.filter((match) => match.exists).length };
}
/** Server clock fallback: settle expired/disconnected rounds even when every client is closed. */
export async function reconcileCustomMatches(matchIds) {
    const now = Date.now();
    const matchRefs = matchIds === undefined
        ? (await db.collection("matches")
            .where("status", "in", ["COUNTDOWN", "IN_PROGRESS", "ROUND_COMPLETE"])
            .limit(100)
            .get()).docs.map((doc) => doc.ref)
        : [...new Set(matchIds)].slice(0, 20).map((id) => matchRef(id));
    for (const matchDocumentRef of matchRefs) {
        try {
            let countdownCleanup;
            await db.runTransaction(async (tx) => {
                const snap = await tx.get(matchDocumentRef);
                if (!snap.exists)
                    return;
                const match = snap.data();
                const members = match.members;
                const uids = match.participantUids;
                if (match.status === "COUNTDOWN") {
                    const countdownEndsAtMillis = Number(match.countdownEndsAtMillis ?? 0);
                    if (now < countdownEndsAtMillis)
                        return;
                    if (canFinalizeQuickMatchCountdown(String(match.status), countdownEndsAtMillis, now, members)) {
                        const players = Object.values(members).filter((m) => m.joined && m.active);
                        const participantUids = players.map((player) => player.uid);
                        startRoundOneInTx(tx, matchDocumentRef, matchDocumentRef.id, players, Number(match.timerSeconds), now);
                        countdownCleanup = { invitedUids: Object.keys(members), participantUids, started: true };
                    }
                    else {
                        tx.update(matchDocumentRef, { status: "CANCELLED", updatedAt: FieldValue.serverTimestamp() });
                        countdownCleanup = { invitedUids: Object.keys(members), participantUids: [], started: false };
                    }
                    return;
                }
                if (match.status === "ROUND_COMPLETE") {
                    if (now - Number(match.roundResolvedAtMillis ?? 0) < 1_200)
                        return;
                    const active = uids.filter((playerUid) => members[playerUid]?.joined && members[playerUid]?.active);
                    const firstToThree = Object.values(members).find((m) => m.roundWins >= 3)?.uid;
                    if (firstToThree || active.length <= 1 || Number(match.currentRound) >= maxRoundsFor(match)) {
                        const forcedWinner = firstToThree ??
                            (active.length === 1 ? active[0] : active.length === 0 ? null : undefined);
                        await finalizeMatch(tx, matchDocumentRef.id, match, now, forcedWinner);
                        return;
                    }
                    const nextRound = Number(match.currentRound) + 1;
                    const timer = Number(match.timerSeconds);
                    tx.update(matchDocumentRef, {
                        status: "IN_PROGRESS", currentRound: nextRound,
                        currentRoundStartedAtMillis: now, deadlineAtMillis: now + timer * 1000,
                        roundResolvedAtMillis: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp(),
                    });
                    tx.set(privateRoundRef(matchDocumentRef.id, nextRound), { answer: randomAnswer(), startedAtMillis: now });
                    tx.set(matchDocumentRef.collection("rounds").doc(String(nextRound)), {
                        number: nextRound, winnerUid: null, pointsAwarded: {}, guessesUsed: {},
                        startedAtMillis: now, deadlineAtMillis: now + timer * 1000, status: "ACTIVE",
                    });
                    return;
                }
                if (match.status !== "IN_PROGRESS")
                    return;
                const roundNumber = Number(match.currentRound);
                const activeUids = uids.filter((playerUid) => members[playerUid]?.joined && members[playerUid]?.active);
                const presenceDocs = await Promise.all(activeUids.map((playerUid) => tx.get(db.collection("presence").doc(playerUid))));
                const offlineUids = new Set(presenceDocs.filter((presence) => {
                    const lastSeen = Number(presence.get("lastSeenMillis") ?? 0);
                    return !presence.exists || presence.get("state") === "OFFLINE" || now - lastSeen > 90_000;
                }).map((presence) => presence.id));
                const expired = now >= Number(match.deadlineAtMillis);
                if (!expired && offlineUids.size === 0)
                    return;
                offlineUids.forEach((playerUid) => { members[playerUid] = { ...members[playerUid], active: false, ready: false }; });
                const joinedUids = uids.filter((playerUid) => members[playerUid]?.joined);
                const progressDocs = await Promise.all(joinedUids.map((playerUid) => tx.get(playerRef(matchDocumentRef.id, roundNumber, playerUid))));
                const progressByUid = new Map(progressDocs.map((document) => [document.id, document]));
                const activeAfter = joinedUids.filter((playerUid) => members[playerUid]?.active);
                const used = Object.fromEntries(progressDocs.map((progress) => [
                    progress.id,
                    Array.isArray(progress.get("guesses")) ? progress.get("guesses").length : 0,
                ]));
                const finalSnapshots = activeAfter.length <= 1
                    ? await Promise.all(uids.map((playerUid) => tx.get(userRef(playerUid))))
                    : undefined;
                offlineUids.forEach((playerUid) => {
                    const progress = progressByUid.get(playerUid);
                    const guesses = Array.isArray(progress?.get("guesses")) ? progress.get("guesses") : [];
                    tx.set(playerRef(matchDocumentRef.id, roundNumber, playerUid), {
                        guesses, guessMarks: progress?.get("guessMarks") ?? [], failed: true, solved: false,
                        updatedAt: FieldValue.serverTimestamp(),
                    }, { merge: true });
                });
                if (expired || activeAfter.length <= 1) {
                    const winnerUid = activeAfter.length === 1 ? activeAfter[0] : null;
                    const updatedMatch = { ...match, members };
                    closeRound(tx, matchDocumentRef.id, updatedMatch, winnerUid, used, now, expired ? "TIMEOUT" : "FORFEIT", 0);
                    if (activeAfter.length <= 1) {
                        await finalizeMatch(tx, matchDocumentRef.id, updatedMatch, now, winnerUid, finalSnapshots);
                    }
                }
                else {
                    const stillPlaying = activeAfter.filter((playerUid) => {
                        const progress = progressByUid.get(playerUid);
                        return progress?.get("failed") !== true && progress?.get("solved") !== true;
                    });
                    if (stillPlaying.length === 0) {
                        const updatedMatch = { ...match, members };
                        closeRound(tx, matchDocumentRef.id, updatedMatch, null, used, now, "NO_SOLVE", 0);
                    }
                    else {
                        tx.update(matchDocumentRef, { members, updatedAt: FieldValue.serverTimestamp() });
                    }
                }
            });
            if (countdownCleanup) {
                await syncPresenceAndClearMatchInvites(matchDocumentRef.id, countdownCleanup.invitedUids, countdownCleanup.participantUids, countdownCleanup.started);
            }
        }
        catch (error) {
            console.error(`Failed to reconcile match ${matchDocumentRef.id}`, error);
        }
    }
}
