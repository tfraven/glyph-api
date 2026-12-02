export type DailyScoreProjection = {
  dailyWins: number;
  dailyGamesPlayed: number;
  currentStreak: number;
  maxStreak: number;
};

export function addVerifiedDailyResult(
  previous: DailyScoreProjection,
  month: { wins: number; gamesPlayed: number },
  won: boolean,
  wonYesterday: boolean,
) {
  const dailyGamesPlayed = Math.max(0, previous.dailyGamesPlayed) + 1;
  const dailyWins = Math.max(0, previous.dailyWins) + (won ? 1 : 0);
  const currentStreak = won ? (wonYesterday ? Math.max(0, previous.currentStreak) + 1 : 1) : 0;
  const maxStreak = Math.max(Math.max(0, previous.maxStreak), currentStreak);
  const monthlyGamesPlayed = Math.max(0, month.gamesPlayed) + 1;
  const monthlyWins = Math.max(0, month.wins) + (won ? 1 : 0);
  return {
    daily: {
      dailyWins,
      dailyGamesPlayed,
      currentStreak,
      maxStreak,
      winPercent: Math.round(dailyWins * 100 / dailyGamesPlayed),
    },
    monthly: {
      wins: monthlyWins,
      gamesPlayed: monthlyGamesPlayed,
      winPercent: Math.round(monthlyWins * 100 / monthlyGamesPlayed),
    },
  };
}
