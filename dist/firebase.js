import { getApps, initializeApp } from "firebase-admin/app";
if (getApps().length === 0) {
    initializeApp({
        projectId: process.env.FIREBASE_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? "glyph-48c66",
    });
}
