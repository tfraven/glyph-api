import { cert, getApps, initializeApp, type ServiceAccount } from "firebase-admin/app";

function serviceAccountFromEnvironment(): ServiceAccount | undefined {
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.trim();
  if (!clientEmail && !privateKey) return undefined;
  if (!clientEmail || !privateKey) {
    throw new Error("Both FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must be set together.");
  }

  return {
    projectId: process.env.FIREBASE_PROJECT_ID?.trim() || process.env.GOOGLE_CLOUD_PROJECT?.trim() || "glyph-48c66",
    clientEmail,
    privateKey: privateKey.replace(/\\n/g, "\n"),
  };
}

let serviceAccount: ServiceAccount | undefined;
let configError: string | undefined;
try {
  serviceAccount = serviceAccountFromEnvironment();
} catch (error) {
  configError = error instanceof Error ? error.message : "Invalid Firebase service account configuration.";
}

export const firebaseAdminCredentialsError = configError ?? (
  serviceAccount === undefined && process.env.VERCEL === "1"
    ? "Glyph API Firebase credentials are missing. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY in Vercel and redeploy."
    : undefined
);
export const firebaseAdminCredentialsConfigured = !firebaseAdminCredentialsError;

if (getApps().length === 0) {
  initializeApp({
    projectId: process.env.FIREBASE_PROJECT_ID?.trim() || process.env.GOOGLE_CLOUD_PROJECT?.trim() || "glyph-48c66",
    ...(serviceAccount ? { credential: cert(serviceAccount) } : {}),
  });
}
