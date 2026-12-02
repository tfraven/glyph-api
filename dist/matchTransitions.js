/** API v1 keeps host-start behavior; API v2+ starts a countdown when both quick-match players are ready. */
export function shouldStartQuickMatchCountdown(apiVersion, status, ready, members) {
    if (apiVersion < 2 || status !== "WAITING" || !ready)
        return false;
    const players = Object.values(members).filter((member) => member.joined && member.active);
    return players.length >= 2 && players.every((member) => member.ready);
}
/** This server-side check lets countdown recovery run even if both clients disconnect. */
export function canFinalizeQuickMatchCountdown(status, countdownEndsAtMillis, nowMillis, members) {
    if (status !== "COUNTDOWN" || nowMillis < countdownEndsAtMillis)
        return false;
    const players = Object.values(members).filter((member) => member.joined && member.active);
    return players.length >= 2 && players.every((member) => member.ready);
}
export function dailyGuessWasAlreadyUsed(guesses, guess) {
    return guesses.includes(guess);
}
export function dailyRequestWasAlreadyApplied(requestIds, requestId) {
    return requestIds.includes(requestId);
}
