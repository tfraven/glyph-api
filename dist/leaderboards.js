import "./firebase.js";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
const db = getFirestore();
function requireUid(request) {
    const uid = request.auth?.uid;
    if (!uid)
        throw new ApiError("unauthenticated", "Sign in to view Glyph leaderboards.");
    return uid;
}
function dateKey(value) {
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}
function leaderboardRow(uid, data, scoreField, requireVerifiedDaily = false) {
    if (requireVerifiedDaily && data.verifiedDaily !== true)
        return null;
    if (typeof data.username !== "string" || data.username.length === 0)
        return null;
    return {
        uid,
        username: data.username,
        photoUrl: typeof data.photoUrl === "string" ? data.photoUrl : null,
        score: Number(data[scoreField] ?? 0),
        wins: Number(data.wins ?? data.dailyWins ?? 0),
        gamesPlayed: Number(data.gamesPlayed ?? data.dailyGamesPlayed ?? 0),
        winPercent: Number(data.winPercent ?? data.dailyWinPercent ?? 0),
        currentStreak: Number(data.currentStreak ?? 0),
        maxStreak: Number(data.maxStreak ?? 0),
        duelRating: Number(data.duelRating ?? 1000),
    };
}
/** Builds ranked score projections from the signed-in account's completed Daily records. */
export async function syncLeaderboardStats(request) {
    const uid = requireUid(request);
    const userRef = db.collection("users").doc(uid);
    const publicRef = db.collection("publicProfiles").doc(uid);
    const [profileSnap, publicSnap, gamesSnap] = await Promise.all([
        userRef.get(), publicRef.get(), userRef.collection("games").get(),
    ]);
    const username = publicSnap.get("username") ?? profileSnap.get("username");
    if (typeof username !== "string" || username.length === 0) {
        throw new ApiError("failed-precondition", "Set your Glyph username before joining leaderboards.");
    }
    const photoUrl = typeof publicSnap.get("photoUrl") === "string" ? publicSnap.get("photoUrl") : null;
    const dailyByDate = new Map();
    for (const doc of gamesSnap.docs) {
        const data = doc.data();
        const date = dateKey(data.date);
        if (data.mode !== "DAILY" || data.verifiedDaily !== true || !date)
            continue;
        const completedAt = Number(data.completedAt ?? 0);
        const previous = dailyByDate.get(date);
        if (!previous || completedAt < previous.completedAt) {
            dailyByDate.set(date, { won: data.won === true, completedAt });
        }
    }
    const dailyGames = [...dailyByDate.entries()].sort(([a], [b]) => a.localeCompare(b));
    const dailyWins = dailyGames.filter(([, result]) => result.won).length;
    const today = new Date().toISOString().slice(0, 10);
    let currentStreak = 0;
    let cursor = new Date(`${today}T00:00:00.000Z`);
    if (dailyByDate.get(today)?.won !== true)
        cursor.setUTCDate(cursor.getUTCDate() - 1);
    while (dailyByDate.get(cursor.toISOString().slice(0, 10))?.won === true) {
        currentStreak++;
        cursor.setUTCDate(cursor.getUTCDate() - 1);
    }
    let runningStreak = 0;
    let maxStreak = 0;
    let previousDate = null;
    for (const [date, result] of dailyGames) {
        const parsed = new Date(`${date}T00:00:00.000Z`);
        const consecutive = previousDate !== null && parsed.getTime() - previousDate.getTime() === 86_400_000;
        runningStreak = result.won ? (consecutive ? runningStreak + 1 : 1) : 0;
        maxStreak = Math.max(maxStreak, runningStreak);
        previousDate = parsed;
    }
    const dailyGamesPlayed = dailyGames.length;
    const dailyWinPercent = dailyGamesPlayed === 0 ? 0 : Math.round(dailyWins * 100 / dailyGamesPlayed);
    const monthKey = today.slice(0, 7);
    const monthlyGames = dailyGames.filter(([date]) => date.startsWith(monthKey));
    const monthlyWins = monthlyGames.filter(([, result]) => result.won).length;
    const monthlyGamesPlayed = monthlyGames.length;
    const monthlyWinPercent = monthlyGamesPlayed === 0 ? 0 : Math.round(monthlyWins * 100 / monthlyGamesPlayed);
    const duelRating = Number(profileSnap.get("duelRating") ?? publicSnap.get("duelRating") ?? 1000);
    const updatedAt = FieldValue.serverTimestamp();
    const batch = db.batch();
    batch.set(publicRef, { uid, username, photoUrl, duelRating, updatedAt }, { merge: true });
    batch.set(db.collection("dailyLeaderboard").doc(uid), {
        uid, username, wins: dailyWins, gamesPlayed: dailyGamesPlayed,
        winPercent: dailyWinPercent, currentStreak, maxStreak, verifiedDaily: true, updatedAt,
    });
    const projection = {
        uid, username, photoUrl, dailyWins, dailyGamesPlayed, dailyWinPercent,
        currentStreak, maxStreak, duelRating, verifiedDaily: true, updatedAt,
    };
    batch.set(db.collection("leaderboardStats").doc(uid), projection);
    batch.set(db.collection("monthlyLeaderboards").doc(monthKey).collection("players").doc(uid), {
        ...projection,
        wins: monthlyWins, gamesPlayed: monthlyGamesPlayed, winPercent: monthlyWinPercent,
    });
    await batch.commit();
    return { synced: true, dailyWins, monthlyWins, duelRating, monthKey };
}
/** Endless scores are excluded; only Daily results and Ranked Duel rating appear here. */
export async function getGlyphLeaderboard(request) {
    const uid = requireUid(request);
    const category = request.data?.category;
    if (category !== "daily" && category !== "monthly" && category !== "overall" && category !== "friends" && category !== "duels") {
        throw new ApiError("invalid-argument", "Choose a valid leaderboard.");
    }
    const monthKey = new Date().toISOString().slice(0, 7);
    let rows = [];
    if (category === "duels") {
        const snap = await db.collection("publicProfiles").orderBy("duelRating", "desc").limit(100).get();
        rows = snap.docs.map((doc) => leaderboardRow(doc.id, doc.data(), "duelRating")).filter((row) => row !== null);
    }
    else if (category === "friends") {
        const friendDocs = await db.collection("users").doc(uid).collection("friends").get();
        const friendIds = [...new Set([uid, ...friendDocs.docs.map((doc) => doc.id)])].slice(0, 101);
        rows = (await Promise.all(friendIds.map(async (friendUid) => {
            const stats = await db.collection("leaderboardStats").doc(friendUid).get();
            if (stats.exists && stats.get("verifiedDaily") === true) {
                return leaderboardRow(friendUid, stats.data(), "dailyWins", true);
            }
            const [daily, profile] = await Promise.all([
                db.collection("dailyLeaderboard").doc(friendUid).get(),
                db.collection("publicProfiles").doc(friendUid).get(),
            ]);
            if (!daily.exists || daily.get("verifiedDaily") !== true)
                return null;
            return leaderboardRow(friendUid, {
                ...daily.data(), photoUrl: profile.get("photoUrl") ?? null,
            }, "wins", true);
        }))).filter((row) => row !== null);
    }
    else if (category === "monthly") {
        const snap = await db.collection("monthlyLeaderboards").doc(monthKey).collection("players")
            .where("verifiedDaily", "==", true).orderBy("wins", "desc").limit(100).get();
        rows = snap.docs.map((doc) => leaderboardRow(doc.id, doc.data(), "wins", true)).filter((row) => row !== null);
    }
    else {
        const collection = category === "daily" ? "dailyLeaderboard" : "leaderboardStats";
        const scoreField = category === "daily" ? "wins" : "dailyWins";
        const snap = await db.collection(collection).where("verifiedDaily", "==", true)
            .orderBy(scoreField, "desc").limit(100).get();
        if (category === "daily") {
            const profiles = await Promise.all(snap.docs.map((doc) => db.collection("publicProfiles").doc(doc.id).get()));
            rows = snap.docs.map((doc, index) => leaderboardRow(doc.id, {
                ...doc.data(), photoUrl: profiles[index]?.get("photoUrl") ?? null,
            }, "wins", true)).filter((row) => row !== null);
        }
        else {
            rows = snap.docs.map((doc) => leaderboardRow(doc.id, doc.data(), "dailyWins", true))
                .filter((row) => row !== null);
        }
    }
    rows.sort((a, b) => b.score - a.score || b.winPercent - a.winPercent || b.currentStreak - a.currentStreak || a.username.localeCompare(b.username));
    return { category, monthKey: category === "monthly" ? monthKey : null, entries: rows.map((row, index) => ({ ...row, rank: index + 1 })) };
}
