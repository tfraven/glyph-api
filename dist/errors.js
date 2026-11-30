export class ApiError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "ApiError";
    }
}
export const statusForCode = (code) => ({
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
