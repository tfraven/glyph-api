export type ReadyPlayer = { joined: boolean; active: boolean; ready: boolean };

/** API v1 keeps host-start behavior; API v2+ starts a countdown when both quick-match players are ready. */
export function shouldStartQuickMatchCountdown(
  apiVersion: number,
  status: string,
  ready: boolean,
  members: Record<string, ReadyPlayer>,
): boolean {
  if (apiVersion < 2 || status !== "WAITING" || !ready) return false;
  const players = Object.values(members).filter((member) => member.joined && member.active);
  return players.length >= 2 && players.every((member) => member.ready);
}

/** This server-side check lets countdown recovery run even if both clients disconnect. */
export function canFinalizeQuickMatchCountdown(
  status: string,
  countdownEndsAtMillis: number,
  nowMillis: number,
  members: Record<string, ReadyPlayer>,
): boolean {
  if (status !== "COUNTDOWN" || nowMillis < countdownEndsAtMillis) return false;
  const players = Object.values(members).filter((member) => member.joined && member.active);
  return players.length >= 2 && players.every((member) => member.ready);
}

export function dailyGuessWasAlreadyUsed(guesses: readonly string[], guess: string): boolean {
  return guesses.includes(guess);
}

export function dailyRequestWasAlreadyApplied(requestIds: readonly string[], requestId: string): boolean {
  return requestIds.includes(requestId);
}
