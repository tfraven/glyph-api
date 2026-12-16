import { createHash } from "node:crypto";
import { google } from "googleapis";
import "./firebase.js";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { ApiError } from "./errors.js";
const PACKAGE_NAME = "com.raven.glyph";
const PRODUCT_IDS = new Set(["glyph_plus_monthly", "glyph_plus_yearly"]);
const db = getFirestore();
let cachedPublisher;
function getPublisher() {
    if (cachedPublisher)
        return cachedPublisher;
    const playServiceAccountJson = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim();
    let playCredentials;
    if (playServiceAccountJson) {
        try {
            const parsed = JSON.parse(playServiceAccountJson);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error("not an object");
            }
            playCredentials = parsed;
            if (typeof playCredentials.private_key === "string" && playCredentials.private_key.includes("\\n")) {
                playCredentials.private_key = playCredentials.private_key.replace(/\\n/g, "\n");
            }
        }
        catch {
            throw new ApiError("unavailable", "Google Play service account credentials are invalid.");
        }
    }
    else if (process.env.FIREBASE_CLIENT_EMAIL?.trim() && process.env.FIREBASE_PRIVATE_KEY?.trim()) {
        playCredentials = {
            project_id: process.env.FIREBASE_PROJECT_ID?.trim() || process.env.GOOGLE_CLOUD_PROJECT?.trim() || "glyph-48c66",
            client_email: process.env.FIREBASE_CLIENT_EMAIL.trim(),
            private_key: process.env.FIREBASE_PRIVATE_KEY.trim().replace(/\\n/g, "\n"),
        };
    }
    cachedPublisher = google.androidpublisher({
        version: "v3",
        auth: new google.auth.GoogleAuth({
            ...(playCredentials ? { credentials: playCredentials } : {}),
            scopes: ["https://www.googleapis.com/auth/androidpublisher"],
        }),
    });
    return cachedPublisher;
}
function requiredUid(request) {
    const uid = request.auth?.uid;
    if (!uid)
        throw new ApiError("unauthenticated", "Sign in before verifying a subscription.");
    return uid;
}
async function verifyAndApplySubscription(uid, productId, purchaseToken, allowPlanChange = false) {
    const { data } = await getPublisher().purchases.subscriptionsv2.get({
        packageName: PACKAGE_NAME,
        token: purchaseToken,
    });
    const expectedAccountId = createHash("sha256").update(uid).digest("hex");
    if (data.externalAccountIdentifiers?.obfuscatedExternalAccountId !== expectedAccountId) {
        throw new ApiError("permission-denied", "This purchase belongs to a different Glyph account.");
    }
    const lineItem = data.lineItems?.find((item) => item.productId === productId)
        ?? (allowPlanChange ? data.lineItems?.find((item) => typeof item.productId === "string" && PRODUCT_IDS.has(item.productId)) : undefined);
    if (!lineItem?.productId)
        throw new ApiError("permission-denied", "The purchase does not match this Glyph plan.");
    const resolvedProductId = lineItem.productId;
    const expiresAtMillis = lineItem.expiryTime ? Date.parse(lineItem.expiryTime) : 0;
    const state = data.subscriptionState ?? "SUBSCRIPTION_STATE_UNSPECIFIED";
    const paidState = state === "SUBSCRIPTION_STATE_ACTIVE" ||
        state === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" ||
        state === "SUBSCRIPTION_STATE_CANCELED";
    const active = paidState && Number.isFinite(expiresAtMillis) && expiresAtMillis > Date.now();
    await db.collection("users").doc(uid).set({
        premium: {
            active,
            productId: resolvedProductId,
            expiresAtMillis: Number.isFinite(expiresAtMillis) ? expiresAtMillis : 0,
            subscriptionState: state,
            verifiedAt: FieldValue.serverTimestamp(),
        },
    }, { merge: true });
    await db.collection("billingTokens").doc(createHash("sha256").update(purchaseToken).digest("hex")).set({
        uid,
        productId: resolvedProductId,
        updatedAt: FieldValue.serverTimestamp(),
    });
    return {
        active,
        productId: resolvedProductId,
        expiresAtMillis: Number.isFinite(expiresAtMillis) ? expiresAtMillis : 0,
        subscriptionState: state,
    };
}
export async function verifyGlyphSubscription(request) {
    const uid = requiredUid(request);
    const purchaseToken = request.data?.purchaseToken;
    const productId = request.data?.productId;
    if (typeof purchaseToken !== "string" || purchaseToken.length < 20 || purchaseToken.length > 2_048 ||
        /[\u0000-\u001f\u007f]/.test(purchaseToken) ||
        typeof productId !== "string" || !PRODUCT_IDS.has(productId)) {
        throw new ApiError("invalid-argument", "The subscription details are invalid.");
    }
    try {
        return await verifyAndApplySubscription(uid, productId, purchaseToken);
    }
    catch (error) {
        if (error instanceof ApiError)
            throw error;
        throw new ApiError("internal", "Google Play could not verify this subscription.");
    }
}
/** Handles authenticated Pub/Sub push notifications from Google Play RTDN. */
export async function processPlaySubscriptionNotification(body) {
    const message = body.message;
    const encoded = message?.data;
    if (typeof encoded !== "string")
        return { ignored: true };
    let payload;
    try {
        payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    }
    catch {
        throw new ApiError("invalid-argument", "The Pub/Sub message payload is invalid.");
    }
    const notice = payload?.subscriptionNotification;
    const purchaseToken = notice?.purchaseToken;
    if (payload?.packageName !== PACKAGE_NAME || typeof purchaseToken !== "string")
        return { ignored: true };
    const tokenId = createHash("sha256").update(purchaseToken).digest("hex");
    const tokenSnapshot = await db.collection("billingTokens").doc(tokenId).get();
    if (!tokenSnapshot.exists)
        return { ignored: true };
    const { uid, productId } = tokenSnapshot.data() ?? {};
    if (typeof uid !== "string" || typeof productId !== "string" || !PRODUCT_IDS.has(productId))
        return { ignored: true };
    try {
        await verifyAndApplySubscription(uid, productId, purchaseToken, true);
        return { processed: true };
    }
    catch (error) {
        if (error instanceof ApiError)
            throw error;
        throw new ApiError("internal", "Google Play could not process this subscription notification.");
    }
}
