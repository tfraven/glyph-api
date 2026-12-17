import { createHash, randomBytes } from "node:crypto";
import "./firebase.js";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
import { parseAdMobSsvQuery, verifyAdMobSsvSignature } from "./admob.js";
const db = getFirestore();
const STARTING_ENDLESS_CREDITS = 5;
const AD_REWARD_CREDITS = 5;
const AD_HINT_CREDITS = 1;
const DEFAULT_AD_UNIT = "ca-app-pub-4715061326676029/4247062180";
const AD_UNIT_ID = process.env.ADMOB_REWARDED_AD_UNIT_ID?.trim() || DEFAULT_AD_UNIT;
const AD_UNIT_CALLBACK_ID = AD_UNIT_ID.slice(AD_UNIT_ID.lastIndexOf("/") + 1);
const AD_KEYS_URL = "https://gstatic.com/admob/reward/verifier-keys.json";
const SESSION_TTL_MS = 48 * 60 * 60 * 1000;
const SESSION_COOLDOWN_MS = 20 * 1000;
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let cachedKeys;
function uidFor(request) {
    const uid = request.auth?.uid;
    if (!uid)
        throw new ApiError("unauthenticated", "Sign in to use Endless plays.");
    return uid;
}
function walletRef(uid) { return db.collection("users").doc(uid).collection("wallets").doc("endless"); }
function hintWalletRef(uid) { return db.collection("users").doc(uid).collection("wallets").doc("hints"); }
function userRef(uid) { return db.collection("users").doc(uid); }
function isConfiguredAdUnit(callbackAdUnit) {
    // The SDK uses the full ca-app-pub ID; AdMob SSV sends only its numeric unit ID.
    return callbackAdUnit === AD_UNIT_CALLBACK_ID || callbackAdUnit === AD_UNIT_ID;
}
function requestRef(uid, requestId) {
    return db.collection("users").doc(uid).collection("endlessPlayRequests").doc(requestId);
}
function hasPremium(user) {
    const premium = user.get("premium");
    return premium?.active === true && Number(premium.expiresAtMillis ?? 0) > Date.now();
}
export function validateEndlessRequestId(value) {
    if (typeof value !== "string" || !REQUEST_ID_PATTERN.test(value)) {
        throw new ApiError("invalid-argument", "The Endless play request is invalid.");
    }
    return value;
}
export async function getEndlessWallet(request) {
    const uid = uidFor(request);
    const user = userRef(uid);
    const wallet = walletRef(uid);
    let balance = STARTING_ENDLESS_CREDITS;
    let premium = false;
    let rewardedAds = 0;
    await db.runTransaction(async (tx) => {
        const [userSnapshot, walletSnapshot] = await Promise.all([tx.get(user), tx.get(wallet)]);
        premium = hasPremium(userSnapshot);
        balance = walletSnapshot.exists ? Math.max(0, Number(walletSnapshot.get("balance") ?? 0)) : STARTING_ENDLESS_CREDITS;
        rewardedAds = Math.max(0, Number(walletSnapshot.get("rewardedAds") ?? 0));
        if (!walletSnapshot.exists)
            tx.create(wallet, { balance, rewardedAds, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    });
    return { balance, premium, rewardedAds };
}
export async function consumeEndlessPlay(request) {
    const uid = uidFor(request);
    const requestId = validateEndlessRequestId(request.data.requestId);
    const user = userRef(uid);
    const wallet = walletRef(uid);
    const idempotency = requestRef(uid, requestId);
    let balance = STARTING_ENDLESS_CREDITS;
    let premium = false;
    let rewardedAds = 0;
    let alreadyApplied = false;
    await db.runTransaction(async (tx) => {
        const [userSnapshot, walletSnapshot, requestSnapshot] = await Promise.all([
            tx.get(user), tx.get(wallet), tx.get(idempotency),
        ]);
        premium = hasPremium(userSnapshot);
        balance = walletSnapshot.exists ? Math.max(0, Number(walletSnapshot.get("balance") ?? 0)) : STARTING_ENDLESS_CREDITS;
        rewardedAds = Math.max(0, Number(walletSnapshot.get("rewardedAds") ?? 0));
        if (requestSnapshot.exists) {
            alreadyApplied = true;
            balance = walletSnapshot.exists ? Math.max(0, Number(walletSnapshot.get("balance") ?? 0)) : balance;
            return;
        }
        if (!premium && balance <= 0)
            throw new ApiError("resource-exhausted", "No Endless plays remain. Watch a reward ad to earn more.");
        const nextBalance = premium ? balance : balance - 1;
        if (!walletSnapshot.exists)
            tx.create(wallet, { balance: nextBalance, rewardedAds, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
        else if (!premium)
            tx.update(wallet, { balance: nextBalance, updatedAt: FieldValue.serverTimestamp() });
        tx.create(idempotency, {
            balanceAfter: nextBalance,
            premium,
            createdAt: FieldValue.serverTimestamp(),
        });
        balance = nextBalance;
    });
    return { balance, premium, rewardedAds, alreadyApplied };
}
export async function createRewardedAdSession(request) {
    const uid = uidFor(request);
    const rewardType = request.data.rewardType === undefined ? "ENDLESS" : request.data.rewardType;
    if (rewardType !== "ENDLESS" && rewardType !== "HINT") {
        throw new ApiError("invalid-argument", "Choose a valid reward type.");
    }
    const token = randomBytes(32).toString("base64url");
    const session = db.collection("adRewardSessions").doc(token);
    const rateLimit = db.collection("users").doc(uid).collection("adRewardState").doc("rateLimit");
    const now = Date.now();
    const expiresAtMillis = now + SESSION_TTL_MS;
    await db.runTransaction(async (tx) => {
        const previous = await tx.get(rateLimit);
        if (Number(previous.get("createdAtMillis") ?? 0) > now - SESSION_COOLDOWN_MS) {
            throw new ApiError("resource-exhausted", "Please wait before requesting another reward ad.");
        }
        tx.set(session, {
            uid,
            rewardType,
            status: "PENDING",
            expiresAtMillis,
            expiresAt: Timestamp.fromMillis(expiresAtMillis),
            createdAt: FieldValue.serverTimestamp(),
        });
        tx.set(rateLimit, { createdAtMillis: now });
    });
    return { customData: token, expiresAtMillis };
}
export async function getHintWallet(request) {
    const uid = uidFor(request);
    const wallet = await hintWalletRef(uid).get();
    return { credits: Math.max(0, Number(wallet.get("credits") ?? 0)) };
}
export async function consumeHintCredit(request) {
    const uid = uidFor(request);
    const requestId = request.data.requestId;
    if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) {
        throw new ApiError("invalid-argument", "The hint request is invalid.");
    }
    const wallet = hintWalletRef(uid);
    const spend = db.collection("users").doc(uid).collection("hintRequests").doc(requestId);
    let credits = 0;
    let duplicate = false;
    await db.runTransaction(async (tx) => {
        const [walletSnap, spendSnap] = await Promise.all([tx.get(wallet), tx.get(spend)]);
        credits = Math.max(0, Number(walletSnap.get("credits") ?? 0));
        if (spendSnap.exists) {
            duplicate = true;
            return;
        }
        if (credits < 1)
            throw new ApiError("resource-exhausted", "Watch a rewarded ad to earn a hint credit.");
        credits -= 1;
        tx.set(wallet, { credits, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        tx.create(spend, { createdAt: FieldValue.serverTimestamp() });
    });
    return { credits, duplicate };
}
async function admobKeys() {
    if (cachedKeys && cachedKeys.expiresAt > Date.now())
        return cachedKeys.keys;
    const response = await fetch(AD_KEYS_URL, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok)
        throw new Error(`AdMob key server returned ${response.status}.`);
    const body = await response.json();
    const keys = new Map((body.keys ?? [])
        .filter((key) => Number.isSafeInteger(key.keyId) && typeof key.pem === "string")
        .map((key) => [String(key.keyId), key.pem]));
    if (keys.size === 0)
        throw new Error("AdMob verification keys are unavailable.");
    cachedKeys = { keys, expiresAt: Date.now() + 23 * 60 * 60 * 1000 };
    return keys;
}
export async function processAdMobSsv(query) {
    let callback;
    try {
        callback = parseAdMobSsvQuery(query);
    }
    catch {
        throw new ApiError("invalid-argument", "The AdMob reward callback is malformed.");
    }
    let publicKey;
    try {
        publicKey = (await admobKeys()).get(callback.keyId);
    }
    catch (error) {
        throw new ApiError("unavailable", error instanceof Error ? error.message : "AdMob verification keys are unavailable.");
    }
    if (!publicKey || !verifyAdMobSsvSignature(callback, publicKey)) {
        throw new ApiError("permission-denied", "The AdMob reward callback signature is invalid.");
    }
    // AdMob's URL verification request can omit these optional fields. A signed
    // callback without the app's one-time reward session is acknowledged but can
    // never create or update a wallet.
    const userId = callback.userId;
    const customData = callback.customData;
    const transactionId = callback.transactionId;
    const canCredit = Boolean(userId && userId.length <= 128 && !/[\\/\u0000-\u001f]/.test(userId) &&
        customData && /^[A-Za-z0-9_-]{43}$/.test(customData) &&
        transactionId && transactionId.length <= 256 && !/[\u0000-\u001f]/.test(transactionId) &&
        callback.adUnit);
    if (!canCredit)
        return { credited: false, duplicate: false, verificationOnly: true };
    // The app's five-play reward is fixed by its one-time server session. AdMob's
    // signed item/amount labels can differ from the app reward and must not strand it.
    if (!isConfiguredAdUnit(callback.adUnit)) {
        return { credited: false, duplicate: false, verificationOnly: true };
    }
    const session = db.collection("adRewardSessions").doc(customData);
    const wallet = walletRef(userId);
    const hintWallet = hintWalletRef(userId);
    // Preserve legacy hexadecimal document IDs; hash other opaque IDs so an ID
    // containing Firestore's path separator cannot break transaction writes.
    const transactionDocId = /^[A-Fa-f0-9]{16,128}$/.test(transactionId)
        ? transactionId
        : createHash("sha256").update(transactionId).digest("hex");
    const transaction = db.collection("adMobRewardTransactions")
        .doc(transactionDocId);
    let duplicate = false;
    await db.runTransaction(async (tx) => {
        const [sessionSnapshot, transactionSnapshot, walletSnapshot, hintWalletSnapshot] = await Promise.all([
            tx.get(session), tx.get(transaction), tx.get(wallet), tx.get(hintWallet),
        ]);
        if (transactionSnapshot.exists) {
            duplicate = true;
            return;
        }
        if (!sessionSnapshot.exists || sessionSnapshot.get("uid") !== userId ||
            sessionSnapshot.get("status") !== "PENDING" ||
            Number(sessionSnapshot.get("expiresAtMillis") ?? 0) < Date.now()) {
            throw new ApiError("failed-precondition", "The AdMob reward session is invalid or expired.");
        }
        const rewardType = sessionSnapshot.get("rewardType") === "HINT" ? "HINT" : "ENDLESS";
        const credits = rewardType === "HINT" ? AD_HINT_CREDITS : AD_REWARD_CREDITS;
        if (rewardType === "HINT") {
            tx.set(hintWallet, {
                credits: Math.max(0, Number(hintWalletSnapshot.get("credits") ?? 0)) + AD_HINT_CREDITS,
                updatedAt: FieldValue.serverTimestamp(),
                ...(hintWalletSnapshot.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
            }, { merge: true });
        }
        else {
            const balance = Math.max(0, Number(walletSnapshot.get("balance") ?? STARTING_ENDLESS_CREDITS));
            tx.set(wallet, {
                balance: balance + AD_REWARD_CREDITS,
                rewardedAds: Math.max(0, Number(walletSnapshot.get("rewardedAds") ?? 0)) + 1,
                updatedAt: FieldValue.serverTimestamp(),
                ...(walletSnapshot.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
            }, { merge: true });
        }
        tx.update(session, { status: "REWARDED", transactionId: callback.transactionId, rewardedAt: FieldValue.serverTimestamp() });
        tx.create(transaction, {
            uid: userId,
            sessionToken: customData,
            transactionId,
            rewardType,
            credits,
            createdAt: FieldValue.serverTimestamp(),
        });
    });
    return { credited: !duplicate, duplicate };
}
