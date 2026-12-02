export type ApiRequest = {
  auth?: { uid?: string } | null;
  data: Record<string, unknown>;
  apiVersion?: 1 | 2 | 3;
};

export class ApiError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export const statusForCode = (code: string): number => ({
  "invalid-argument": 400,
  unauthenticated: 401,
  "permission-denied": 403,
  "not-found": 404,
  "already-exists": 409,
  "failed-precondition": 409,
  "resource-exhausted": 429,
  "deadline-exceeded": 408,
  unavailable: 503,
  internal: 500,
}[code] ?? 500);
