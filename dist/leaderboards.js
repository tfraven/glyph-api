import "./firebase.js";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
import { rebuildDailyProjectionsFromGames } from "./leaderboardProjection.js";
const db = getFirestore();
function requireUid(request) {
    const uid = request.auth?.uid;
    if (!uid)
        throw new ApiError("unauthenticated", "Sign in to view Glyph leaderboards.");
    return uid;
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
        ...(typeof data.guessesUsed === "number" ? { _guessesUsed: data.guessesUsed } : {}),
    };
}
/** Refreshes names and ratings from bounded projections, or backfills once if projections are missing. */
export async function syncLeaderboardStats(request) {
    const uid = requireUid(request);
    const userRef = db.collection("users").doc(uid);
    const publicRef = db.collection("publicProfiles").doc(uid);
    const dailyRef = db.collection("dailyLeaderboard").doc(uid);
    const statsRef = db.collection("leaderboardStats").doc(uid);
    const today = new Date().toISOString().slice(0, 10);
    const monthKey = today.slice(0, 7);
    const monthlyRef = db.collection("monthlyLeaderboards").doc(monthKey).collection("players").doc(uid);
    const todayDailyRef = db.collection("dailyLeaderboards").doc(today).collection("players").doc(uid);
    const [profileSnap, publicSnap, dailySnap, statsSnap, monthlySnap, todayDailySnap] = await Promise.all([
        userRef.get(), publicRef.get(), dailyRef.get(), statsRef.get(), monthlyRef.get(), todayDailyRef.get(),
    ]);
    const username = publicSnap.get("username") ?? profileSnap.get("username");
    if (typeof username !== "string" || username.length === 0) {
        throw new ApiError("failed-precondition", "Set your Glyph username before joining leaderboards.");
    }
    const photoUrl = typeof publicSnap.get("photoUrl") === "string" ? publicSnap.get("photoUrl") : null;
    const duelRating = Number(profileSnap.get("duelRating") ?? publicSnap.get("duelRating") ?? 1000);
    const updatedAt = FieldValue.serverTimestamp();
    const batch = db.batch();
    batch.set(publicRef, { uid, username, photoUrl, duelRating, updatedAt }, { merge: true });
    if (!statsSnap.exists) {
        const gamesSnap = await userRef.collection("games").where("verifiedDaily", "==", true).get();
        const verifiedGames = gamesSnap.docs.map((doc) => ({
            date: String(doc.get("date") ?? ""),
            won: doc.get("won") === true,
            guessesUsed: Number(doc.get("guessesUsed") ?? 6),
        }));
        const rebuilt = rebuildDailyProjectionsFromGames(verifiedGames);
        if (rebuilt.overall.dailyGamesPlayed > 0) {
            const projection = {
                uid,
                username,
                photoUrl,
                duelRating,
                dailyWins: rebuilt.overall.dailyWins,
                dailyGamesPlayed: rebuilt.overall.dailyGamesPlayed,
                dailyWinPercent: rebuilt.overall.dailyWinPercent,
                currentStreak: rebuilt.overall.currentStreak,
                maxStreak: rebuilt.overall.maxStreak,
                lastDailyDate: rebuilt.overall.lastDailyDate,
                verifiedDaily: true,
                updatedAt,
            };
            batch.set(statsRef, projection, { merge: true });
            batch.set(dailyRef, {
                uid,
                username,
                wins: rebuilt.overall.dailyWins,
                gamesPlayed: rebuilt.overall.dailyGamesPlayed,
                winPercent: rebuilt.overall.dailyWinPercent,
                currentStreak: rebuilt.overall.currentStreak,
                maxStreak: rebuilt.overall.maxStreak,
                lastDailyDate: rebuilt.overall.lastDailyDate,
                verifiedDaily: true,
                updatedAt,
            }, { merge: true });
            for (const [mKey, monthStats] of rebuilt.byMonth.entries()) {
                const mRef = db.collection("monthlyLeaderboards").doc(mKey).collection("players").doc(uid);
                batch.set(mRef, {
                    ...projection,
                    wins: monthStats.wins,
                    gamesPlayed: monthStats.gamesPlayed,
                    winPercent: monthStats.winPercent,
                    monthKey: mKey,
                }, { merge: true });
            }
            const todayGame = rebuilt.byDate.get(today);
            if (todayGame) {
                batch.set(todayDailyRef, {
                    ...projection,
                    wins: todayGame.won ? 1 : 0,
                    won: todayGame.won,
                    guessesUsed: todayGame.guessesUsed,
                    gamesPlayed: rebuilt.overall.dailyGamesPlayed,
                    winPercent: rebuilt.overall.dailyWinPercent,
                    date: today,
                }, { merge: true });
            }
            await batch.commit();
            const rebuiltMonth = rebuilt.byMonth.get(monthKey);
            return {
                synced: true,
                dailyWins: rebuilt.overall.dailyWins,
                monthlyWins: rebuiltMonth?.wins ?? 0,
                duelRating,
                verifiedDaily: true,
                monthKey,
            };
        }
    }
    const existingStats = statsSnap.data() ?? {};
    const existingDaily = dailySnap.data() ?? {};
    const verifiedDaily = existingStats.verifiedDaily === true || existingDaily.verifiedDaily === true;
    if (dailySnap.exists)
        batch.set(dailyRef, { uid, username, updatedAt }, { merge: true });
    if (statsSnap.exists)
        batch.set(statsRef, { uid, username, photoUrl, duelRating, updatedAt }, { merge: true });
    if (monthlySnap.exists)
        batch.set(monthlyRef, { uid, username, photoUrl, duelRating, updatedAt }, { merge: true });
    if (todayDailySnap.exists)
        batch.set(todayDailyRef, { uid, username, photoUrl, duelRating, updatedAt }, { merge: true });
    await batch.commit();
    return {
        synced: true,
        dailyWins: Number(existingStats.dailyWins ?? existingDaily.wins ?? 0),
        monthlyWins: Number(monthlySnap.get("wins") ?? 0),
        duelRating,
        verifiedDaily,
        monthKey,
    };
}
/** Endless scores are excluded; only Daily results and Ranked Duel rating appear here. */
export async function getGlyphLeaderboard(request) {
    const uid = requireUid(request);
    const category = request.data?.category;
    if (category !== "daily" && category !== "monthly" && category !== "overall" && category !== "friends" && category !== "duels") {
        throw new ApiError("invalid-argument", "Choose a valid leaderboard.");
    }
    const today = new Date().toISOString().slice(0, 10);
    const monthKey = today.slice(0, 7);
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
    else if (category === "daily") {
        const snap = await db.collection("dailyLeaderboards").doc(today).collection("players")
            .where("verifiedDaily", "==", true).orderBy("wins", "desc").limit(100).get();
        rows = snap.docs.map((doc) => leaderboardRow(doc.id, doc.data(), "wins", true)).filter((row) => row !== null);
    }
    else {
        const snap = await db.collection("leaderboardStats").where("verifiedDaily", "==", true)
            .orderBy("dailyWins", "desc").limit(100).get();
        rows = snap.docs.map((doc) => leaderboardRow(doc.id, doc.data(), "dailyWins", true))
            .filter((row) => row !== null);
    }
    rows.sort((a, b) => {
        const scoreDiff = b.score - a.score;
        if (scoreDiff !== 0)
            return scoreDiff;
        if (category === "daily") {
            const guessDiff = Number(a._guessesUsed ?? 99) - Number(b._guessesUsed ?? 99);
            if (guessDiff !== 0)
                return guessDiff;
        }
        return b.winPercent - a.winPercent || b.currentStreak - a.currentStreak || a.username.localeCompare(b.username);
    });
    return {
        category,
        monthKey: category === "monthly" ? monthKey : null,
        entries: rows.map((row, index) => {
            const { _guessesUsed: _, ...cleanRow } = row;
            return { ...cleanRow, rank: index + 1 };
        }),
    };
}
