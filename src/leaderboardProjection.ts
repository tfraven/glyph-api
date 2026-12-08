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

export type VerifiedDailyGameRecord = {
  date: string;
  won: boolean;
  guessesUsed: number;
};

export type RebuiltDailyProjections = {
  overall: {
    dailyWins: number;
    dailyGamesPlayed: number;
    dailyWinPercent: number;
    currentStreak: number;
    maxStreak: number;
    lastDailyDate: string | null;
  };
  byMonth: Map<string, { wins: number; gamesPlayed: number; winPercent: number }>;
  byDate: Map<string, VerifiedDailyGameRecord>;
};

function previousUtcDate(date: string): string {
  const day = new Date(`${date}T00:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

/** Rebuilds overall, monthly, and per-date projections from verified Daily game records. */
export function rebuildDailyProjectionsFromGames(games: readonly VerifiedDailyGameRecord[]): RebuiltDailyProjections {
  const byDate = new Map<string, VerifiedDailyGameRecord>();
  for (const game of games) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(game.date)) continue;
    const existing = byDate.get(game.date);
    if (!existing || (!existing.won && game.won)) {
      byDate.set(game.date, {
        date: game.date,
        won: game.won === true,
        guessesUsed: Number.isFinite(game.guessesUsed) ? Math.max(1, Math.min(6, game.guessesUsed)) : 6,
      });
    }
  }
  const ordered = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  let overall: DailyScoreProjection = { dailyWins: 0, dailyGamesPlayed: 0, currentStreak: 0, maxStreak: 0 };
  let winPercent = 0;
  let lastDailyDate: string | null = null;
  const byMonth = new Map<string, { wins: number; gamesPlayed: number; winPercent: number }>();

  for (const game of ordered) {
    const monthKey = game.date.slice(0, 7);
    const prevMonth = byMonth.get(monthKey) ?? { wins: 0, gamesPlayed: 0, winPercent: 0 };
    const prevDate = previousUtcDate(game.date);
    const wonYesterday = lastDailyDate === prevDate && byDate.get(prevDate)?.won === true;
    const next = addVerifiedDailyResult(overall, prevMonth, game.won, wonYesterday);
    overall = next.daily;
    winPercent = next.daily.winPercent;
    lastDailyDate = game.date;
    byMonth.set(monthKey, next.monthly);
  }

  return {
    overall: {
      dailyWins: overall.dailyWins,
      dailyGamesPlayed: overall.dailyGamesPlayed,
      dailyWinPercent: winPercent,
      currentStreak: overall.currentStreak,
      maxStreak: overall.maxStreak,
      lastDailyDate,
    },
    byMonth,
    byDate,
  };
}
