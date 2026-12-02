import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import "./firebase.js";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
const db = getFirestore();
const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const answerWords = readWords("glyph-answers.bin");
const acceptedWords = readWords("glyph-guesses.bin");
answerWords.forEach((word) => acceptedWords.add(word));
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
function randomAnswer() {
    const words = [...answerWords];
    if (words.length === 0)
        throw new ApiError("internal", "The Daily word list is unavailable.");
    return words[randomInt(words.length)];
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
    const ref = puzzleRef(date);
    let answer = "";
    await db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        if (snapshot.exists) {
            answer = String(snapshot.get("answer") ?? "");
            return;
        }
        answer = randomAnswer();
        tx.create(ref, { date, answer, createdAt: FieldValue.serverTimestamp() });
    });
    if (!/^[a-z]{5}$/.test(answer))
        throw new ApiError("internal", "The Daily puzzle is unavailable.");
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
export async function submitDailyGuess(request) {
    const uid = requireUid(request);
    const guess = request.data?.guess;
    const requestId = request.data?.requestId;
    if (typeof guess !== "string" || !/^[a-zA-Z]{5}$/.test(guess)) {
        throw new ApiError("invalid-argument", "Enter a five-letter guess.");
    }
    if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
        throw new ApiError("invalid-argument", "The guess request ID is invalid.");
    }
    const normalizedGuess = guess.toLowerCase();
    if (!acceptedWords.has(normalizedGuess))
        throw new ApiError("invalid-argument", "Not in word list.");
    const date = currentPuzzleDate();
    if (request.data?.date !== date) {
        throw new ApiError("failed-precondition", "A new Daily puzzle is available. Refresh and try again.");
    }
    const answer = await ensureDailyPuzzle(date);
    const puzzleDocument = puzzleRef(date);
    const progressDocument = progressRef(uid, date);
    let result;
    await db.runTransaction(async (tx) => {
        const [puzzleSnapshot, progressSnapshot] = await Promise.all([
            tx.get(puzzleDocument), tx.get(progressDocument),
        ]);
        if (!puzzleSnapshot.exists || puzzleSnapshot.get("answer") !== answer) {
            throw new ApiError("failed-precondition", "The Daily puzzle changed. Refresh and try again.");
        }
        const current = progressSnapshot.data();
        const currentGuesses = Array.isArray(current?.guesses) ? current.guesses : [];
        const currentMarks = Array.isArray(current?.guessMarks) ? current.guessMarks : [];
        const requestIds = Array.isArray(current?.requestIds) ? current.requestIds : [];
        if (requestIds.includes(requestId)) {
            result = publicState(date, current, answer);
            return;
        }
        if (current?.solved === true || current?.failed === true || currentGuesses.length >= 6) {
            throw new ApiError("failed-precondition", "Today's Daily puzzle is already complete.");
        }
        if (currentGuesses.includes(normalizedGuess)) {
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
            tx.set(historyRef(uid, date), {
                date,
                mode: "DAILY",
                won: solved,
                guessesUsed: nextGuesses.length,
                completedAt: Date.now(),
                verifiedDaily: true,
            });
        }
        result = publicState(date, nextProgress, answer);
    });
    if (!result)
        throw new ApiError("internal", "The Daily guess could not be saved.");
    return result;
}
