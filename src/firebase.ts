import { cert, getApps, initializeApp, type ServiceAccount } from "firebase-admin/app";

function normalizePrivateKey(account: Record<string, unknown>): void {
  if (typeof account.private_key === "string" && account.private_key.includes("\\n")) {
    account.private_key = account.private_key.replace(/\\n/g, "\n");
  }
  if (typeof account.privateKey === "string" && account.privateKey.includes("\\n")) {
    account.privateKey = account.privateKey.replace(/\\n/g, "\n");
  }
}

function serviceAccountFromEnvironment(): ServiceAccount | undefined {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      const account = parsed as Record<string, unknown>;
      normalizePrivateKey(account);
      const hasProjectId = typeof account.project_id === "string" || typeof account.projectId === "string";
      const hasClientEmail = typeof account.client_email === "string" || typeof account.clientEmail === "string";
      const hasPrivateKey = typeof account.private_key === "string" || typeof account.privateKey === "string";
      if (!hasProjectId || !hasClientEmail || !hasPrivateKey) {
        throw new Error("required fields are missing");
      }
      return account as ServiceAccount;
    } catch {
      throw new Error(
        "FIREBASE_SERVICE_ACCOUNT_JSON must be a full Firebase service account JSON object with project_id, client_email, and private_key."
      );
    }
  }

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
    ? "Glyph API Firebase credentials are missing. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY (or FIREBASE_SERVICE_ACCOUNT_JSON) in Vercel and redeploy."
    : undefined
);
export const firebaseAdminCredentialsConfigured = !firebaseAdminCredentialsError;

if (getApps().length === 0) {
  initializeApp({
    projectId: process.env.FIREBASE_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? "glyph-48c66",
    ...(serviceAccount ? { credential: cert(serviceAccount) } : {}),
  });
}
