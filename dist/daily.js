import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import "./firebase.js";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
import { normalizeDailyGuessSubmission } from "./dailyValidation.js";
import { guessWasAlreadyUsed, dailyRequestWasAlreadyApplied } from "./matchTransitions.js";
import { addVerifiedDailyResult } from "./leaderboardProjection.js";
const db = getFirestore();
const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const answerWords = readEligibleAnswers();
function readEligibleAnswers() {
    const projectAsset = join(process.cwd(), "assets", "glyph-eligible-answers.txt");
    const moduleAsset = join(moduleDirectory, "assets", "glyph-eligible-answers.txt");
    return new Set(readFileSync(existsSync(projectAsset) ? projectAsset : moduleAsset, "utf8")
        .split(/\r?\n/).map(word => word.trim()).filter(word => /^[a-z]{5}$/.test(word)));
}
const acceptedWords = readWords("glyph-guesses.bin");
const eligibleGuesses = readEligibleGuesses();
function readEligibleGuesses() {
    const projectAsset = join(process.cwd(), "assets", "glyph-eligible-guesses.txt");
    const moduleAsset = join(moduleDirectory, "assets", "glyph-eligible-guesses.txt");
    return new Set(readFileSync(existsSync(projectAsset) ? projectAsset : moduleAsset, "utf8")
        .split(/\r?\n/).map(word => word.trim()).filter(word => /^[a-z]{5}$/.test(word)));
}
answerWords.forEach((word) => acceptedWords.add(word));
const dailyAnswerCache = new Map();
const RECENT_PUZZLE_LOOKBACK_DAYS = 14;
const MAX_DAILY_CACHE_SIZE = 30;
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
        throw new ApiError("unauthenticated", "Sign in to play the Daily puzzle.");
    return uid;
}
function currentPuzzleDate() {
    return new Date().toISOString().slice(0, 10);
}
function puzzleRef(date) {
    return db.collection("dailyPuzzles").doc(date);
}
function progressRef(uid, date) {
    return db.collection("users").doc(uid).collection("dailyProgress").doc(date);
}
function historyRef(uid, date) {
    return db.collection("users").doc(uid).collection("games").doc(`daily_${date}`);
}
function previousDate(date) {
    const day = new Date(`${date}T00:00:00.000Z`);
    day.setUTCDate(day.getUTCDate() - 1);
    return day.toISOString().slice(0, 10);
}
function cacheDailyAnswer(date, answer) {
    if (dailyAnswerCache.size >= MAX_DAILY_CACHE_SIZE && !dailyAnswerCache.has(date)) {
        const oldestKey = dailyAnswerCache.keys().next().value;
        if (oldestKey !== undefined)
            dailyAnswerCache.delete(oldestKey);
    }
    dailyAnswerCache.set(date, answer);
}
function randomAnswer(excluded = new Set()) {
    const allWords = [...answerWords];
    if (allWords.length === 0)
        throw new ApiError("internal", "The Daily word list is unavailable.");
    const eligible = excluded.size > 0 ? allWords.filter((word) => !excluded.has(word)) : allWords;
    const pool = eligible.length > 0 ? eligible : allWords;
    return pool[randomInt(pool.length)];
}
async function recentDailyAnswers(date) {
    const recentDates = [];
    let cursor = date;
    for (let i = 0; i < RECENT_PUZZLE_LOOKBACK_DAYS; i++) {
        cursor = previousDate(cursor);
        recentDates.push(cursor);
    }
    const snapshots = await db.getAll(...recentDates.map((d) => puzzleRef(d)));
    const excluded = new Set();
    snapshots.forEach((snap) => {
        const word = snap.get("answer");
        if (typeof word === "string" && /^[a-z]{5}$/.test(word))
            excluded.add(word);
    });
    return excluded;
}
function marks(answer, guess) {
    const result = Array(5).fill("ABSENT");
    const remaining = new Map();
    for (let index = 0; index < 5; index++) {
        if (guess[index] === answer[index])
            result[index] = "CORRECT";
        else
            remaining.set(answer[index], (remaining.get(answer[index]) ?? 0) + 1);
    }
    for (let index = 0; index < 5; index++) {
        if (result[index] === "CORRECT")
            continue;
        const count = remaining.get(guess[index]) ?? 0;
        if (count > 0) {
            result[index] = "PRESENT";
            remaining.set(guess[index], count - 1);
        }
    }
    return result;
}
async function ensureDailyPuzzle(date) {
    const cached = dailyAnswerCache.get(date);
    if (cached && /^[a-z]{5}$/.test(cached))
        return cached;
    const ref = puzzleRef(date);
    const existing = await ref.get();
    if (existing.exists) {
        const existingAnswer = String(existing.get("answer") ?? "");
        if (!/^[a-z]{5}$/.test(existingAnswer))
            throw new ApiError("internal", "The Daily puzzle is unavailable.");
        cacheDailyAnswer(date, existingAnswer);
        return existingAnswer;
    }
    const excluded = await recentDailyAnswers(date);
    let answer = "";
    await db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        if (snapshot.exists) {
            answer = String(snapshot.get("answer") ?? "");
            return;
        }
        answer = randomAnswer(excluded);
        tx.create(ref, { date, answer, createdAt: FieldValue.serverTimestamp() });
    });
    if (!/^[a-z]{5}$/.test(answer))
        throw new ApiError("internal", "The Daily puzzle is unavailable.");
    cacheDailyAnswer(date, answer);
    return answer;
}
function publicState(date, progress, answer) {
    const guesses = Array.isArray(progress?.guesses) ? progress.guesses : [];
    const guessMarks = Array.isArray(progress?.guessMarks) ? progress.guessMarks : [];
    const solved = progress?.solved === true;
    const failed = progress?.failed === true;
    const complete = solved || failed;
    return {
        date,
        gameId: `daily_${date}`,
        guesses,
        marks: guessMarks,
        solved,
        failed,
        outcome: solved ? "WON" : failed ? "LOST" : "PLAYING",
        answer: complete ? answer : null,
    };
}
export async function getDailyGameState(request) {
    const uid = requireUid(request);
    const date = currentPuzzleDate();
    const answer = await ensureDailyPuzzle(date);
    const snapshot = await progressRef(uid, date).get();
    return publicState(date, snapshot.data(), answer);
}
export async function getDailyHint(request) {
    const uid = requireUid(request);
    const date = currentPuzzleDate();
    const answer = await ensureDailyPuzzle(date);
    const progress = await progressRef(uid, date).get();
    if (progress.get("solved") === true || progress.get("failed") === true) {
        throw new ApiError("failed-precondition", "Today's Daily puzzle is already complete.");
    }
    const isFree = request.data.free === true;
    if (request.data.free !== undefined && typeof request.data.free !== "boolean") {
        throw new ApiError("invalid-argument", "The hint request is invalid.");
    }
    const freeRef = db.collection("users").doc(uid).collection("dailyHints").doc(date);
    const hintWallet = db.collection("users").doc(uid).collection("wallets").doc("hints");
    await db.runTransaction(async (tx) => {
        const [freeSnap, walletSnap] = await Promise.all([tx.get(freeRef), tx.get(hintWallet)]);
        if (isFree) {
            if (freeSnap.exists)
                throw new ApiError("resource-exhausted", "Your free Daily hint has already been used.");
            tx.create(freeRef, { usedAt: FieldValue.serverTimestamp() });
            return;
        }
        const credits = Math.max(0, Number(walletSnap.get("credits") ?? 0));
        if (credits < 1)
            throw new ApiError("resource-exhausted", "Watch a rewarded ad to earn a hint credit.");
        tx.set(hintWallet, { credits: credits - 1, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    });
    return { hint: `The word starts with ${answer[0].toUpperCase()}.`, date };
}
export async function submitDailyGuess(request) {
    const uid = requireUid(request);
    const submission = normalizeDailyGuessSubmission(request.data ?? {});
    const normalizedGuess = submission.guess;
    const requestId = submission.requestId;
    if (!acceptedWords.has(normalizedGuess))
        throw new ApiError("invalid-argument", "Not in word list.");
    const date = currentPuzzleDate();
    if (submission.date !== date) {
        throw new ApiError("failed-precondition", "A new Daily puzzle is available. Refresh and try again.");
    }
    const answer = await ensureDailyPuzzle(date);
    if (!eligibleGuesses.has(normalizedGuess) && normalizedGuess !== answer) {
        throw new ApiError("invalid-argument", "Use a base word without plurals or verb inflections.");
    }
    const puzzleDocument = puzzleRef(date);
    const progressDocument = progressRef(uid, date);
    const completedGame = historyRef(uid, date);
    const yesterdayGame = historyRef(uid, previousDate(date));
    const userDocument = db.collection("users").doc(uid);
    const profileDocument = db.collection("publicProfiles").doc(uid);
    const dailyProjection = db.collection("dailyLeaderboard").doc(uid);
    const dailyDateProjection = db.collection("dailyLeaderboards").doc(date).collection("players").doc(uid);
    const statsProjection = db.collection("leaderboardStats").doc(uid);
    const monthKey = date.slice(0, 7);
    const monthlyProjection = db.collection("monthlyLeaderboards").doc(monthKey).collection("players").doc(uid);
    let result;
    await db.runTransaction(async (tx) => {
        const [puzzleSnapshot, progressSnapshot, historySnapshot, yesterdaySnapshot, userSnapshot, profileSnapshot, dailySnapshot, statsSnapshot, monthlySnapshot] = await Promise.all([
            tx.get(puzzleDocument), tx.get(progressDocument), tx.get(completedGame), tx.get(yesterdayGame), tx.get(userDocument),
            tx.get(profileDocument), tx.get(dailyProjection), tx.get(statsProjection), tx.get(monthlyProjection),
        ]);
        if (!puzzleSnapshot.exists || puzzleSnapshot.get("answer") !== answer) {
            throw new ApiError("failed-precondition", "The Daily puzzle changed. Refresh and try again.");
        }
        const current = progressSnapshot.data();
        const currentGuesses = Array.isArray(current?.guesses) ? current.guesses : [];
        const currentMarks = Array.isArray(current?.guessMarks) ? current.guessMarks : [];
        const requestIds = Array.isArray(current?.requestIds) ? current.requestIds : [];
        if (dailyRequestWasAlreadyApplied(requestIds, requestId)) {
            result = publicState(date, current, answer);
            return;
        }
        if (current?.solved === true || current?.failed === true || currentGuesses.length >= 6) {
            throw new ApiError("failed-precondition", "Today's Daily puzzle is already complete.");
        }
        if (guessWasAlreadyUsed(currentGuesses, normalizedGuess)) {
            throw new ApiError("already-exists", "You already tried that word today.");
        }
        const nextGuesses = [...currentGuesses, normalizedGuess];
        const nextMarks = [...currentMarks, marks(answer, normalizedGuess)];
        const solved = normalizedGuess === answer;
        const failed = !solved && nextGuesses.length === 6;
        const nextProgress = {
            guesses: nextGuesses,
            guessMarks: nextMarks,
            requestIds: [...requestIds, requestId],
            solved,
            failed,
        };
        tx.set(progressDocument, {
            ...nextProgress,
            date,
            ...(solved || failed ? { completedAtMillis: Date.now() } : {}),
            updatedAt: FieldValue.serverTimestamp(),
        });
        if (solved || failed) {
            const completedAt = Date.now();
            tx.set(completedGame, {
                date,
                mode: "DAILY",
                won: solved,
                guessesUsed: nextGuesses.length,
                completedAt,
                verifiedDaily: true,
            });
            // Update bounded projections in the same transaction as the server-verified result.
            // The only history read is yesterday's document; leaderboard sync never scans all games.
            if (historySnapshot.get("verifiedDaily") !== true) {
                const rawUsername = profileSnapshot.get("username") ?? userSnapshot.get("username");
                const username = typeof rawUsername === "string" && rawUsername.length > 0 ? rawUsername : "";
                const existingStats = statsSnapshot.data() ?? {};
                const existingDaily = dailySnapshot.data() ?? {};
                const previousDateKey = previousDate(date);
                const lastDailyDate = typeof existingStats.lastDailyDate === "string"
                    ? existingStats.lastDailyDate
                    : typeof existingDaily.lastDailyDate === "string" ? existingDaily.lastDailyDate : previousDateKey;
                const previousProjection = {
                    dailyWins: Number(existingStats.dailyWins ?? existingDaily.wins ?? 0),
                    dailyGamesPlayed: Number(existingStats.dailyGamesPlayed ?? existingDaily.gamesPlayed ?? 0),
                    currentStreak: Number(existingStats.currentStreak ?? existingDaily.currentStreak ?? 0),
                    maxStreak: Number(existingStats.maxStreak ?? existingDaily.maxStreak ?? 0),
                };
                const monthData = monthlySnapshot.data() ?? {};
                const projected = addVerifiedDailyResult(previousProjection, {
                    wins: Number(monthData.wins ?? 0),
                    gamesPlayed: Number(monthData.gamesPlayed ?? 0),
                }, solved, lastDailyDate === previousDateKey && yesterdaySnapshot.get("verifiedDaily") === true && yesterdaySnapshot.get("won") === true);
                const photoUrl = profileSnapshot.get("photoUrl") ?? null;
                const duelRating = Number(userSnapshot.get("duelRating") ?? profileSnapshot.get("duelRating") ?? 1000);
                const updatedAt = FieldValue.serverTimestamp();
                const projection = {
                    uid, username, photoUrl, duelRating,
                    dailyWins: projected.daily.dailyWins,
                    dailyGamesPlayed: projected.daily.dailyGamesPlayed,
                    dailyWinPercent: projected.daily.winPercent,
                    currentStreak: projected.daily.currentStreak,
                    maxStreak: projected.daily.maxStreak,
                    lastDailyDate: date,
                    verifiedDaily: true,
                    updatedAt,
                };
                tx.set(dailyProjection, {
                    uid, username, wins: projected.daily.dailyWins,
                    gamesPlayed: projected.daily.dailyGamesPlayed,
                    winPercent: projected.daily.winPercent,
                    currentStreak: projected.daily.currentStreak,
                    maxStreak: projected.daily.maxStreak,
                    lastDailyDate: date,
                    verifiedDaily: true,
                    updatedAt,
                });
                tx.set(dailyDateProjection, {
                    ...projection,
                    wins: solved ? 1 : 0,
                    won: solved,
                    guessesUsed: nextGuesses.length,
                    gamesPlayed: projected.daily.dailyGamesPlayed,
                    winPercent: projected.daily.winPercent,
                    date,
                });
                tx.set(statsProjection, projection);
                tx.set(monthlyProjection, {
                    ...projection,
                    wins: projected.monthly.wins,
                    gamesPlayed: projected.monthly.gamesPlayed,
                    winPercent: projected.monthly.winPercent,
                    monthKey,
                });
            }
        }
        result = publicState(date, nextProgress, answer);
    });
    if (!result)
        throw new ApiError("internal", "The Daily guess could not be saved.");
    return result;
}
