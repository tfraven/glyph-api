import { ApiError } from "./errors.js";

export type DailyGuessSubmission = { guess: string; requestId: string; date: string };

/** Accepts only guess intent; client supplied answers and outcome fields are intentionally discarded. */
export function normalizeDailyGuessSubmission(data: Record<string, unknown>): DailyGuessSubmission {
  const guess = typeof data.guess === "string" ? data.guess.trim().toLowerCase() : "";
  if (!/^[a-z]{5}$/.test(guess)) throw new ApiError("invalid-argument", "Enter a five-letter word.");
  const requestId = typeof data.requestId === "string" ? data.requestId : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw new ApiError("invalid-argument", "The guess request ID is invalid.");
  }
  return { guess, requestId, date: typeof data.date === "string" ? data.date : "" };
}
