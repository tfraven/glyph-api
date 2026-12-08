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
export function guessWasAlreadyUsed(guesses, guess) {
    return guesses.includes(guess);
}
export function dailyRequestWasAlreadyApplied(requestIds, requestId) {
    return requestIds.includes(requestId);
}
function averageSolveTime(values) {
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : Number.MAX_SAFE_INTEGER;
}
/** Orders participants by active status, round wins, points, and faster average solve time. */
export function selectMatchWinnerUid(uids, members) {
    const ordered = [...uids].sort((a, b) => {
        const ma = members[a];
        const mb = members[b];
        return Number(mb.active) - Number(ma.active)
            || mb.roundWins - ma.roundWins
            || mb.points - ma.points
            || averageSolveTime(ma.solveTimesMs) - averageSolveTime(mb.solveTimesMs);
    });
    let winnerUid = ordered[0] ?? null;
    if (winnerUid && ordered.length > 1) {
        const first = members[ordered[0]];
        const second = members[ordered[1]];
        if (first.active === second.active &&
            first.roundWins === second.roundWins &&
            first.points === second.points &&
            averageSolveTime(first.solveTimesMs) === averageSolveTime(second.solveTimesMs)) {
            winnerUid = null;
        }
    }
    return { ordered, winnerUid };
}
