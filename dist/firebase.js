import { cert, getApps, initializeApp } from "firebase-admin/app";
function serviceAccountFromEnvironment() {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw)
        return undefined;
    try {
        return JSON.parse(raw);
    }
    catch {
        throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must contain a valid service account JSON object.");
    }
}
if (getApps().length === 0) {
    const serviceAccount = serviceAccountFromEnvironment();
    initializeApp({
        projectId: process.env.FIREBASE_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? "glyph-48c66",
        ...(serviceAccount ? { credential: cert(serviceAccount) } : {}),
    });
}
