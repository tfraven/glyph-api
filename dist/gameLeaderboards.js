import "./firebase.js";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
const db = getFirestore();
const GAME_IDS = new Set(["word_guess", "letter_boxed", "spelling_bee", "crossword", "chordline", "tic_tac_toe", "ludo", "pong"]);
function uidOf(request) {
    const uid = request.auth?.uid;
    if (!uid)
        throw new ApiError("unauthenticated", "Sign in to use game rankings.");
    return uid;
}
function gameIdOf(value) {
    if (typeof value !== "string" || !GAME_IDS.has(value))
        throw new ApiError("invalid-argument", "Choose a valid Glyph game.");
    return value;
}
function utcDate() { return new Date().toISOString().slice(0, 10); }
function publicProfile(uid) { return db.collection("publicProfiles").doc(uid); }
function rankingScore(gamesPlayed, winPercent, currentStreak, averageWinTime) {
    const streak = Math.min(Math.max(0, currentStreak), 30) / 30 * 250;
    const activity = Math.min(Math.max(0, gamesPlayed), 100) / 100 * 200;
    const wins = Math.min(Math.max(0, winPercent), 100) / 100 * 350;
    const speed = averageWinTime <= 0 ? 0 : (1 - Math.min(averageWinTime, 900) / 900) * 200;
    return Math.round(streak + activity + wins + speed);
}
export async function recordGameActivity(request) {
    const uid = uidOf(request);
    const gameId = gameIdOf(request.data.gameId);
    const today = utcDate();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const todayRef = db.collection("gameActivity").doc(uid).collection("days").doc(today);
    const yesterdayRef = db.collection("gameActivity").doc(uid).collection("days").doc(yesterday);
    const summaryRef = db.collection("gameActivity").doc(uid);
    let streak = 1;
    let bestStreak = 1;
    await db.runTransaction(async (tx) => {
        const [todaySnap, yesterdaySnap, summarySnap] = await Promise.all([
            tx.get(todayRef), tx.get(yesterdayRef), tx.get(summaryRef),
        ]);
        if (todaySnap.exists) {
            streak = Number(todaySnap.get("streak") ?? 1);
            bestStreak = Number(summarySnap.get("bestStreak") ?? streak);
            tx.set(todayRef, { games: FieldValue.arrayUnion(gameId), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            return;
        }
        const previousStreak = Number(yesterdaySnap.get("streak") ?? 0);
        streak = previousStreak > 0 ? previousStreak + 1 : 1;
        bestStreak = Math.max(Number(summarySnap.get("bestStreak") ?? 0), streak);
        tx.create(todayRef, { date: today, streak, games: [gameId], createdAt: FieldValue.serverTimestamp() });
        tx.set(summaryRef, { currentStreak: streak, bestStreak, lastPlayedDate: today, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    });
    return { date: today, currentStreak: streak, bestStreak };
}
export async function recordGameResult(request) {
    const uid = uidOf(request);
    const gameId = gameIdOf(request.data.gameId);
    const resultId = request.data.resultId;
    const won = request.data.won;
    const drawn = request.data.drawn === true;
    const durationSeconds = request.data.durationSeconds;
    if (typeof resultId !== "string" || !/^[A-Za-z0-9_-]{10,64}$/.test(resultId) ||
        typeof won !== "boolean" || (request.data.drawn !== undefined && typeof request.data.drawn !== "boolean") ||
        typeof durationSeconds !== "number" || !Number.isInteger(durationSeconds) ||
        durationSeconds < 1 || durationSeconds > 36_000) {
        throw new ApiError("invalid-argument", "The game result is invalid.");
    }
    const score = request.data.score === undefined ? 0 : request.data.score;
    if (typeof score !== "number" || !Number.isSafeInteger(score) || score < 0 || score > 1_000_000) {
        throw new ApiError("invalid-argument", "The game score is invalid.");
    }
    await recordGameActivity({ ...request, data: { ...request.data, gameId } });
    const userRef = db.collection("users").doc(uid);
    const resultRef = userRef.collection("gameResults").doc(`${gameId}_${resultId}`);
    const statsRef = userRef.collection("gameStats").doc(gameId);
    const profileRef = publicProfile(uid);
    const leaderboardRef = db.collection("gameLeaderboards").doc(gameId).collection("players").doc(uid);
    const globalActivityRef = db.collection("gameActivity").doc(uid);
    const tttMatchRef = gameId === "tic_tac_toe" ? db.collection("ticTacToeGames").doc(resultId) : null;
    const boardMatchRef = gameId === "ludo" || gameId === "pong" ? db.collection("boardGames").doc(resultId) : null;
    let response = { recorded: false, duplicate: false };
    await db.runTransaction(async (tx) => {
        const [resultSnap, statsSnap, profileSnap, activitySnap, tttMatchSnap, boardMatchSnap] = await Promise.all([
            tx.get(resultRef), tx.get(statsRef), tx.get(profileRef), tx.get(globalActivityRef),
            tttMatchRef ? tx.get(tttMatchRef) : Promise.resolve(null),
            boardMatchRef ? tx.get(boardMatchRef) : Promise.resolve(null),
        ]);
        if (resultSnap.exists) {
            response = { recorded: false, duplicate: true };
            return;
        }
        if (gameId === "tic_tac_toe") {
            if (!tttMatchSnap?.exists || tttMatchSnap.get("status") !== "COMPLETE" ||
                (tttMatchSnap.get("xUid") !== uid && tttMatchSnap.get("oUid") !== uid)) {
                throw new ApiError("failed-precondition", "Only a completed online match can be ranked.");
            }
            const matchDraw = tttMatchSnap.get("draw") === true;
            if ((tttMatchSnap.get("winnerUid") === uid) !== won || matchDraw !== drawn) {
                throw new ApiError("permission-denied", "The match result does not match the server record.");
            }
        }
        if (gameId === "ludo" || gameId === "pong") {
            const players = boardMatchSnap?.get("participantUids");
            if (!boardMatchSnap?.exists || boardMatchSnap.get("status") !== "COMPLETE" ||
                boardMatchSnap.get("kind") !== gameId || !Array.isArray(players) || !players.includes(uid) ||
                (boardMatchSnap.get("winnerUid") === uid) !== won || drawn || score !== (won ? 1 : 0)) {
                throw new ApiError("permission-denied", "The match result does not match the server record.");
            }
        }
        const username = profileSnap.get("username");
        if (typeof username !== "string" || !username)
            throw new ApiError("failed-precondition", "Set a username before ranking games.");
        const previous = statsSnap.data() ?? {};
        const gamesPlayed = Number(previous.gamesPlayed ?? 0) + 1;
        const wins = Number(previous.wins ?? 0) + (won ? 1 : 0);
        const draws = Number(previous.draws ?? 0) + (drawn ? 1 : 0);
        const winDurationSeconds = Number(previous.winDurationSeconds ?? 0) + (won ? durationSeconds : 0);
        const averageWinTimeSeconds = wins === 0 ? 0 : Math.round(winDurationSeconds / wins);
        const winPercent = Math.floor(wins * 100 / gamesPlayed);
        const currentStreak = Number(activitySnap.get("currentStreak") ?? 0);
        const scoreValue = rankingScore(gamesPlayed, winPercent, currentStreak, averageWinTimeSeconds);
        const stats = {
            gameId, gamesPlayed, wins, losses: gamesPlayed - wins - draws, draws, winPercent, currentStreak,
            bestStreak: Number(activitySnap.get("bestStreak") ?? 0),
            totalDurationSeconds: Number(previous.totalDurationSeconds ?? 0) + durationSeconds,
            winDurationSeconds, averageWinTimeSeconds,
            bestScore: Math.max(Number(previous.bestScore ?? 0), score),
            score: scoreValue,
            updatedAt: FieldValue.serverTimestamp(),
        };
        tx.create(resultRef, { won, drawn, durationSeconds, score, createdAt: FieldValue.serverTimestamp() });
        tx.set(statsRef, stats, { merge: true });
        tx.set(leaderboardRef, {
            uid, username, photoUrl: profileSnap.get("photoUrl") ?? null,
            gamesPlayed, wins, losses: gamesPlayed - wins - draws, draws, winPercent, currentStreak,
            bestStreak: stats.bestStreak, averageWinTimeSeconds, score: scoreValue,
            updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        response = { recorded: true, duplicate: false, ...stats };
    });
    return response;
}
export async function getGameLeaderboard(request) {
    uidOf(request);
    const gameId = gameIdOf(request.data.gameId);
    const snapshot = await db.collection("gameLeaderboards").doc(gameId).collection("players")
        .orderBy("score", "desc").limit(200).get();
    const storedRows = snapshot.docs.map((doc) => ({ uid: doc.id, ...doc.data() }))
        .filter((row) => typeof row.username === "string");
    const today = utcDate();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const rankedRows = await Promise.all(storedRows.map(async (row) => {
        const activity = await db.collection("gameActivity").doc(row.uid).get();
        const lastPlayedDate = String(activity.get("lastPlayedDate") ?? "");
        const currentStreak = lastPlayedDate === today || lastPlayedDate === yesterday
            ? Number(activity.get("currentStreak") ?? 0) : 0;
        return {
            ...row,
            currentStreak,
            bestStreak: Number(activity.get("bestStreak") ?? row.bestStreak ?? 0),
            score: rankingScore(Number(row.gamesPlayed ?? 0), Number(row.winPercent ?? 0), currentStreak, Number(row.averageWinTimeSeconds ?? 0)),
        };
    }));
    const rows = rankedRows
        .sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0) || Number(b.winPercent ?? 0) - Number(a.winPercent ?? 0))
        .slice(0, 100);
    return {
        category: `game:${gameId}`,
        gameId,
        monthKey: null,
        entries: rows.map((row, index) => ({
            uid: row.uid,
            username: String(row.username),
            photoUrl: typeof row.photoUrl === "string" ? row.photoUrl : null,
            score: Number(row.score ?? 0),
            wins: Number(row.wins ?? 0),
            gamesPlayed: Number(row.gamesPlayed ?? 0),
            winPercent: Number(row.winPercent ?? 0),
            currentStreak: Number(row.currentStreak ?? 0),
            maxStreak: Number(row.bestStreak ?? 0),
            averageWinTimeSeconds: Number(row.averageWinTimeSeconds ?? 0),
            duelRating: 1000,
            rank: index + 1,
        })),
    };
}
