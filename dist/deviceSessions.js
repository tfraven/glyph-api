import { randomUUID } from "node:crypto";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { ApiError } from "./errors.js";
const db = getFirestore();
const DEVICE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;
const SESSION_LOCK_LEASE_MS = 30_000;
const SESSION_LOCK_ATTEMPTS = 20;
async function withDeviceSessionLock(uid, action) {
    const lockRef = db.collection("deviceSessionLocks").doc(uid);
    const lockId = randomUUID();
    let acquired = false;
    for (let attempt = 0; attempt < SESSION_LOCK_ATTEMPTS; attempt += 1) {
        acquired = await db.runTransaction(async (transaction) => {
            const lock = await transaction.get(lockRef);
            if (Number(lock.get("expiresAtMillis") ?? 0) > Date.now())
                return false;
            transaction.set(lockRef, { lockId, expiresAtMillis: Date.now() + SESSION_LOCK_LEASE_MS });
            return true;
        });
        if (acquired)
            break;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!acquired)
        throw new ApiError("unavailable", "Another sign-in is being secured. Please try again.");
    try {
        return await action();
    }
    finally {
        await db.runTransaction(async (transaction) => {
            const lock = await transaction.get(lockRef);
            if (lock.get("lockId") === lockId)
                transaction.delete(lockRef);
        });
    }
}
export async function activateDeviceSession(uid, value) {
    if (typeof value !== "string" || !DEVICE_SESSION_ID_PATTERN.test(value)) {
        throw new ApiError("invalid-argument", "This device session is invalid. Sign in again to continue.");
    }
    return withDeviceSessionLock(uid, async () => {
        const auth = getAuth();
        const user = await auth.getUser(uid);
        await auth.setCustomUserClaims(uid, {
            ...(user.customClaims ?? {}),
            glyphDeviceSessionId: value,
        });
        await db.collection("deviceSessions").doc(uid).set({
            deviceSessionId: value,
            updatedAtMillis: Date.now(),
            updatedAt: FieldValue.serverTimestamp(),
        });
        return { active: true };
    });
}
export async function requireActiveDeviceSession(uid, claim) {
    const session = await db.collection("deviceSessions").doc(uid).get();
    if (!session.exists)
        return;
    const activeSessionId = session.get("deviceSessionId");
    if (typeof activeSessionId !== "string" || claim !== activeSessionId) {
        throw new ApiError("unauthenticated", "This account was signed in on another device. Sign in again to continue.");
    }
}
