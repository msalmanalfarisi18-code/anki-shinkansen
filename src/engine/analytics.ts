import type { Card, Deck, DeckPreset, Note, RevlogEntry } from '../types/anki';
import { buildFsrsInstance, getStudyDayKey, toTsFsrsCard } from './scheduler';

function getStudyDayBoundsMs(dayKey: string, rolloverHour: number): { startMs: number; endMs: number } {
  const [y, m, d] = dayKey.split('-').map(Number);
  const startMs = new Date(y, m - 1, d, rolloverHour, 0, 0, 0).getTime();
  const endMs = new Date(y, m - 1, d + 1, rolloverHour, 0, 0, 0).getTime();
  return { startMs, endMs };
}

function createStudyDayKeyResolver(rolloverHour: number): (ts: number) => string {
  const shiftMs = rolloverHour * 3_600_000;
  // Standard whole-hour timezones stay aligned on 1-hour buckets even across DST transitions;
  // fractional-offset zones (e.g. UTC+05:30) fall back to 15-minute buckets.
  const bucketMs = new Date().getTimezoneOffset() % 60 === 0 ? 3_600_000 : 900_000;
  const cache = new Map<number, string>();
  return (ts: number) => {
    const bucket = Math.floor((ts - shiftMs) / bucketMs);
    let key = cache.get(bucket);
    if (key === undefined) {
      key = getStudyDayKey(ts, rolloverHour);
      cache.set(bucket, key);
    }
    return key;
  };
}

export type AnalyticsTimeframe = 30 | 90 | 365 | 'all';

export interface ScopedData {
  scopedDecks: Deck[];
  scopedCards: Card[];
  scopedRevlogAllTime: RevlogEntry[];
  scopedRevlogInWindow: RevlogEntry[];
}

export function filterAnalyticsScope(params: {
  decks: Deck[];
  cards: Card[];
  notes: Note[];
  revlog: RevlogEntry[];
  deckId: string | 'all';
  tag: string | 'all';
  timeframeDays: AnalyticsTimeframe;
  rolloverHour?: number;
  nowMs?: number;
}): ScopedData {
  const nowMs = params.nowMs ?? Date.now();
  const activeDecks = params.decks.filter(d => !d.deletedAt);

  let allowedDeckIds: Set<string> | null = null;
  if (params.deckId !== 'all') {
    const target = activeDecks.find(d => d.id === params.deckId);
    if (target) {
      const prefix = `${target.name}::`;
      allowedDeckIds = new Set(
        activeDecks
          .filter(d => d.id === target.id || d.name.startsWith(prefix))
          .map(d => d.id)
      );
    } else {
      allowedDeckIds = new Set([params.deckId]);
    }
  }

  let allowedNoteIds: Set<string> | null = null;
  if (params.tag !== 'all') {
    const tLow = params.tag.toLowerCase();
    allowedNoteIds = new Set(
      params.notes
        .filter(n => !n.deletedAt)
        .filter(n =>
          (n.tags || []).some(t => {
            const tl = t.toLowerCase();
            return tl === tLow || tl.startsWith(`${tLow}::`);
          })
        )
        .map(n => n.id)
    );
  }

  const scopedCards = params.cards.filter(c => {
    if (c.deletedAt) return false;
    if (allowedDeckIds && !allowedDeckIds.has(c.deckId)) return false;
    if (allowedNoteIds && !allowedNoteIds.has(c.noteId)) return false;
    return true;
  });

  const scopedCardIds = new Set(scopedCards.map(c => c.id));
  const scopedRevlogAllTime = params.revlog.filter(r => {
    if (scopedCardIds.has(r.cardId)) return true;
    if (!allowedNoteIds && allowedDeckIds && allowedDeckIds.has(r.deckId)) return true;
    if (!allowedNoteIds && !allowedDeckIds) return true;
    return false;
  });

  const cutoffMs =
    params.timeframeDays === 'all' ? 0 : nowMs - params.timeframeDays * 86_400_000;
  const scopedRevlogInWindow =
    cutoffMs === 0
      ? scopedRevlogAllTime
      : scopedRevlogAllTime.filter(r => r.reviewedAt >= cutoffMs);

  const scopedDecks = allowedDeckIds
    ? activeDecks.filter(d => allowedDeckIds!.has(d.id))
    : activeDecks;

  return { scopedDecks, scopedCards, scopedRevlogAllTime, scopedRevlogInWindow };
}

/* 1. Today's Pulse */
export function computeTodayPulse(
  cards: Card[],
  revlogAllTime: RevlogEntry[],
  rolloverHour = 4,
  nowMs = Date.now()
) {
  const todayKey = getStudyDayKey(nowMs, rolloverHour);
  const { startMs: todayStartMs, endMs: tomorrowStartMs } = getStudyDayBoundsMs(todayKey, rolloverHour);

  let todayReviews = 0;
  let totalMs = 0;
  let timedCount = 0;
  let againCount = 0;
  const newCardIds = new Set<string>();

  for (const r of revlogAllTime) {
    if (r.reviewedAt < todayStartMs || r.reviewedAt >= tomorrowStartMs) continue;
    todayReviews++;
    if (r.durationMs > 0) {
      totalMs += r.durationMs;
      timedCount++;
    }
    if (r.rating === 1) againCount++;
    if (r.stateBefore === 'New') newCardIds.add(r.cardId);
  }

  const avgSecondsPerCard = timedCount > 0 ? totalMs / timedCount / 1000 : 6.0;
  const todayMinutes = Number((totalMs / 60_000).toFixed(1));
  const passRatePct =
    todayReviews > 0 ? Math.round(((todayReviews - againCount) / todayReviews) * 100) : null;
  const newStudiedToday = newCardIds.size;

  let remainingDueNow = 0;
  for (const c of cards) {
    if (c.deletedAt || c.queue === 'suspended' || c.queue === 'userBuried' || c.queue === 'schedBuried') {
      continue;
    }
    if (c.state === 'New' || c.due <= nowMs) {
      remainingDueNow++;
    }
  }

  const estimatedMinutesLeft = Math.round((remainingDueNow * avgSecondsPerCard) / 60);

  return {
    todayReviews,
    todayMinutes,
    avgSecondsPerCard: Number(avgSecondsPerCard.toFixed(1)),
    againCount,
    passRatePct,
    newStudiedToday,
    remainingDueNow,
    estimatedMinutesLeft,
  };
}

/* 2. True Retention Matrix (Review cards ONLY — excludes learn/relearn) */
export interface TrueRetentionRow {
  label: string;
  youngPassed: number;
  youngTotal: number;
  youngPct: number | null;
  maturePassed: number;
  matureTotal: number;
  maturePct: number | null;
  totalPassed: number;
  totalCount: number;
  totalPct: number | null;
}

interface RetentionAcc {
  youngPassed: number;
  youngTotal: number;
  maturePassed: number;
  matureTotal: number;
}

function finalizeRetentionRow(label: string, acc: RetentionAcc): TrueRetentionRow {
  const totalCount = acc.youngTotal + acc.matureTotal;
  const totalPassed = acc.youngPassed + acc.maturePassed;
  return {
    label,
    youngPassed: acc.youngPassed,
    youngTotal: acc.youngTotal,
    youngPct: acc.youngTotal > 0 ? Number(((acc.youngPassed / acc.youngTotal) * 100).toFixed(1)) : null,
    maturePassed: acc.maturePassed,
    matureTotal: acc.matureTotal,
    maturePct: acc.matureTotal > 0 ? Number(((acc.maturePassed / acc.matureTotal) * 100).toFixed(1)) : null,
    totalPassed,
    totalCount,
    totalPct: totalCount > 0 ? Number(((totalPassed / totalCount) * 100).toFixed(1)) : null,
  };
}

export function computeTrueRetentionMatrix(
  revlogAllTime: RevlogEntry[],
  desiredRetention = 0.88,
  rolloverHour = 4,
  nowMs = Date.now()
) {
  const todayKey = getStudyDayKey(nowMs, rolloverHour);
  const { startMs: todayStartMs, endMs: tomorrowStartMs } = getStudyDayBoundsMs(todayKey, rolloverHour);
  const weekCutoffMs = nowMs - 7 * 86_400_000;
  const monthCutoffMs = nowMs - 30 * 86_400_000;

  const todayAcc: RetentionAcc = { youngPassed: 0, youngTotal: 0, maturePassed: 0, matureTotal: 0 };
  const weekAcc: RetentionAcc = { youngPassed: 0, youngTotal: 0, maturePassed: 0, matureTotal: 0 };
  const monthAcc: RetentionAcc = { youngPassed: 0, youngTotal: 0, maturePassed: 0, matureTotal: 0 };
  const allAcc: RetentionAcc = { youngPassed: 0, youngTotal: 0, maturePassed: 0, matureTotal: 0 };

  for (const r of revlogAllTime) {
    if (r.reviewType !== 'review') continue;
    const passed = r.rating >= 2;
    const isMature = (r.intervalBefore || 0) >= 21;

    if (isMature) {
      allAcc.matureTotal++;
      if (passed) allAcc.maturePassed++;
    } else {
      allAcc.youngTotal++;
      if (passed) allAcc.youngPassed++;
    }

    const ts = r.reviewedAt;
    if (ts >= todayStartMs && ts < tomorrowStartMs) {
      if (isMature) {
        todayAcc.matureTotal++;
        if (passed) todayAcc.maturePassed++;
      } else {
        todayAcc.youngTotal++;
        if (passed) todayAcc.youngPassed++;
      }
    }
    if (ts >= weekCutoffMs) {
      if (isMature) {
        weekAcc.matureTotal++;
        if (passed) weekAcc.maturePassed++;
      } else {
        weekAcc.youngTotal++;
        if (passed) weekAcc.youngPassed++;
      }
    }
    if (ts >= monthCutoffMs) {
      if (isMature) {
        monthAcc.matureTotal++;
        if (passed) monthAcc.maturePassed++;
      } else {
        monthAcc.youngTotal++;
        if (passed) monthAcc.youngPassed++;
      }
    }
  }

  const rows: TrueRetentionRow[] = [
    finalizeRetentionRow('Hari Ini', todayAcc),
    finalizeRetentionRow('7 Hari Terakhir', weekAcc),
    finalizeRetentionRow('30 Hari Terakhir', monthAcc),
    finalizeRetentionRow('Semua Waktu', allAcc),
  ];

  const targetPct = Math.round(desiredRetention * 100);
  const r30 = rows[2];
  let calibrationNote = 'Kumpulkan minimal 20 review untuk menilai kalibrasi target retensi FSRS.';
  if (r30.totalCount >= 20 && r30.totalPct !== null) {
    const diff = r30.totalPct - targetPct;
    if (diff > 5) {
      calibrationNote = `Retensi 30h (${r30.totalPct}%) jauh di atas target (${targetPct}%). Anda bisa menurunkan Desired Retention sedikit untuk menghemat beban review.`;
    } else if (diff < -5) {
      calibrationNote = `Retensi 30h (${r30.totalPct}%) di bawah target (${targetPct}%). Pertimbangkan kurangi kartu baru, pecah kartu gemuk, atau jalankan Optimizer FSRS.`;
    } else {
      calibrationNote = `Retensi 30h (${r30.totalPct}%) selaras dengan target FSRS (${targetPct}%).`;
    }
  }

  return { rows, targetPct, calibrationNote };
}

/* 3. Future Due Forecast */
export function computeFutureDueForecast(
  cards: Card[],
  horizonDays: 30 | 90 | 365,
  rolloverHour = 4,
  nowMs = Date.now()
) {
  const buckets = Array.from({ length: horizonDays + 1 }, (_, i) => ({
    dayOffset: i,
    label: i === 0 ? 'Hari ini' : `+${i}h`,
    backlog: 0,
    youngDue: 0,
    matureDue: 0,
    total: 0,
    cumulative: 0,
  }));

  const todayKey = getStudyDayKey(nowMs, rolloverHour);
  const todayStartMs = new Date(`${todayKey}T00:00:00`).getTime() + rolloverHour * 3_600_000;
  let backlogCount = 0;

  for (const c of cards) {
    if (c.deletedAt || c.queue === 'suspended') continue;
    if (c.state !== 'Review' && c.state !== 'Learning' && c.state !== 'Relearning') continue;

    if (c.due < todayStartMs) {
      buckets[0].backlog++;
      backlogCount++;
      continue;
    }

    const diffDays = Math.floor((c.due - todayStartMs) / 86_400_000);
    if (diffDays < 0 || diffDays > horizonDays) continue;
    if (c.interval >= 21) buckets[diffDays].matureDue++;
    else buckets[diffDays].youngDue++;
  }

  let running = 0;
  let peakDay = 'Hari ini';
  let peakCount = 0;

  for (const b of buckets) {
    b.total = b.backlog + b.youngDue + b.matureDue;
    running += b.total;
    b.cumulative = running;
    if (b.total > peakCount) {
      peakCount = b.total;
      peakDay = b.label;
    }
  }

  return {
    series: buckets,
    totalInHorizon: running,
    avgPerDay: Number((running / (horizonDays + 1)).toFixed(1)),
    peakDay,
    peakCount,
    backlogCount,
  };
}

/* 4. 365-Day Heatmap & True Consecutive Streak */
export function computeHeatmapAndStreak(
  revlogAllTime: RevlogEntry[],
  rolloverHour = 4,
  nowMs = Date.now()
) {
  const getDayKeyCached = createStudyDayKeyResolver(rolloverHour);
  const countsByDay = new Map<string, number>();
  for (const r of revlogAllTime) {
    const key = getDayKeyCached(r.reviewedAt);
    countsByDay.set(key, (countsByDay.get(key) || 0) + 1);
  }

  let maxObserved = 0;
  for (const count of countsByDay.values()) {
    if (count > maxObserved) maxObserved = count;
  }
  const maxDayCount = Math.max(1, maxObserved);
  const days: Array<{ dateKey: string; count: number; level: 0 | 1 | 2 | 3 | 4; weekday: number }> = [];

  for (let i = 364; i >= 0; i--) {
    const ts = nowMs - i * 86_400_000;
    const dateKey = getDayKeyCached(ts);
    const count = countsByDay.get(dateKey) || 0;
    let level: 0 | 1 | 2 | 3 | 4 = 0;
    if (count > 0) {
      const ratio = count / maxDayCount;
      if (ratio >= 0.75) level = 4;
      else if (ratio >= 0.45) level = 3;
      else if (ratio >= 0.2) level = 2;
      else level = 1;
    }
    const d = new Date(`${dateKey}T12:00:00`);
    days.push({ dateKey, count, level, weekday: d.getDay() });
  }

  // Current consecutive streak anchored to today or yesterday
  let currentStreak = 0;
  let cursor = nowMs;
  if (!countsByDay.has(getDayKeyCached(cursor))) {
    cursor -= 86_400_000;
  }
  while (countsByDay.has(getDayKeyCached(cursor))) {
    currentStreak++;
    cursor -= 86_400_000;
  }

  // Longest streak across all recorded history
  const sortedKeys = Array.from(countsByDay.keys()).sort();
  let longestStreak = 0;
  let run = 0;
  let prevMs: number | null = null;
  for (const key of sortedKeys) {
    const curMs = new Date(`${key}T12:00:00`).getTime();
    if (prevMs !== null && Math.round((curMs - prevMs) / 86_400_000) === 1) {
      run++;
    } else {
      run = 1;
    }
    if (run > longestStreak) longestStreak = run;
    prevMs = curMs;
  }

  const daysStudied = days.filter(d => d.count > 0).length;
  const totalInYear = days.reduce((acc, d) => acc + d.count, 0);

  return {
    days,
    currentStreak,
    longestStreak,
    daysStudied,
    pctDaysStudied: Math.round((daysStudied / 365) * 100),
    avgPerStudiedDay: daysStudied > 0 ? Number((totalInYear / daysStudied).toFixed(1)) : 0,
    maxDayCount: countsByDay.size > 0 ? maxDayCount : 0,
  };
}

/* 5. Review History (Count & Minutes) */
export function computeReviewHistorySeries(
  revlogInWindow: RevlogEntry[],
  timeframeDays: AnalyticsTimeframe,
  rolloverHour = 4
) {
  const byWeek = timeframeDays === 365 || timeframeDays === 'all';
  const buckets = new Map<
    string,
    {
      label: string;
      learn: number;
      young: number;
      mature: number;
      relearn: number;
      filtered: number;
      learnMin: number;
      youngMin: number;
      matureMin: number;
      relearnMin: number;
      filteredMin: number;
    }
  >();

  const getDayKeyCached = createStudyDayKeyResolver(rolloverHour);
  const weekKeyCache = new Map<string, string>();
  const getBucketKey = (ts: number) => {
    const dk = getDayKeyCached(ts);
    if (!byWeek) return dk;
    let wk = weekKeyCache.get(dk);
    if (wk === undefined) {
      const d = new Date(`${dk}T12:00:00`);
      const day = (d.getDay() + 6) % 7; // Monday = 0
      d.setDate(d.getDate() - day);
      wk = d.toISOString().slice(0, 10);
      weekKeyCache.set(dk, wk);
    }
    return wk;
  };

  for (const r of revlogInWindow) {
    const key = getBucketKey(r.reviewedAt);
    let b = buckets.get(key);
    if (!b) {
      b = {
        label: key.slice(5), // MM-DD
        learn: 0,
        young: 0,
        mature: 0,
        relearn: 0,
        filtered: 0,
        learnMin: 0,
        youngMin: 0,
        matureMin: 0,
        relearnMin: 0,
        filteredMin: 0,
      };
      buckets.set(key, b);
    }
    const min = Math.max(0, (r.durationMs || 0) / 60_000);
    if (r.reviewType === 'learn') {
      b.learn++;
      b.learnMin += min;
    } else if (r.reviewType === 'relearn') {
      b.relearn++;
      b.relearnMin += min;
    } else if (r.reviewType === 'filtered') {
      b.filtered++;
      b.filteredMin += min;
    } else if ((r.intervalBefore || 0) >= 21) {
      b.mature++;
      b.matureMin += min;
    } else {
      b.young++;
      b.youngMin += min;
    }
  }

  return Array.from(buckets.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, v]) => ({
      ...v,
      learnMin: Number(v.learnMin.toFixed(1)),
      youngMin: Number(v.youngMin.toFixed(1)),
      matureMin: Number(v.matureMin.toFixed(1)),
      relearnMin: Number(v.relearnMin.toFixed(1)),
      filteredMin: Number(v.filteredMin.toFixed(1)),
    }));
}

/* 6. Card Maturity Counts */
export function computeCardMaturity(cards: Card[]) {
  let newCount = 0;
  let learningCount = 0;
  let relearningCount = 0;
  let youngCount = 0;
  let matureCount = 0;
  let suspendedCount = 0;
  let buriedCount = 0;

  for (const c of cards) {
    if (c.deletedAt) continue;
    if (c.queue === 'suspended') suspendedCount++;
    else if (c.queue === 'userBuried' || c.queue === 'schedBuried') buriedCount++;
    else if (c.state === 'New') newCount++;
    else if (c.state === 'Learning') learningCount++;
    else if (c.state === 'Relearning') relearningCount++;
    else if (c.interval >= 21) matureCount++;
    else youngCount++;
  }

  return {
    newCount,
    learningCount,
    relearningCount,
    youngCount,
    matureCount,
    suspendedCount,
    buriedCount,
    totalCount:
      newCount +
      learningCount +
      relearningCount +
      youngCount +
      matureCount +
      suspendedCount +
      buriedCount,
  };
}

/* 7. Answer Buttons Breakdown + Hard-Button Misuse Detector */
function summarizeButtons(name: string, logs: RevlogEntry[]) {
  let againCount = 0;
  let hardCount = 0;
  let goodCount = 0;
  let easyCount = 0;
  for (const r of logs) {
    if (r.rating === 1) againCount++;
    else if (r.rating === 2) hardCount++;
    else if (r.rating === 3) goodCount++;
    else if (r.rating === 4) easyCount++;
  }
  const total = logs.length;
  const pct = (n: number) => (total > 0 ? Number(((n / total) * 100).toFixed(1)) : 0);
  return {
    name,
    total,
    againCount,
    hardCount,
    goodCount,
    easyCount,
    againPct: pct(againCount),
    hardPct: pct(hardCount),
    goodPct: pct(goodCount),
    easyPct: pct(easyCount),
  };
}

export function computeAnswerButtons(revlogInWindow: RevlogEntry[]) {
  const learning = summarizeButtons(
    'Learning',
    revlogInWindow.filter(r => r.reviewType === 'learn' || r.reviewType === 'relearn')
  );
  const young = summarizeButtons(
    'Young (<21h)',
    revlogInWindow.filter(r => r.reviewType === 'review' && (r.intervalBefore || 0) < 21)
  );
  const mature = summarizeButtons(
    'Mature (≥21h)',
    revlogInWindow.filter(r => r.reviewType === 'review' && (r.intervalBefore || 0) >= 21)
  );

  const revTotal = young.total + mature.total;
  const revHard = young.hardCount + mature.hardCount;
  const revAgain = young.againCount + mature.againCount;
  const combinedHardPct = revTotal > 0 ? (revHard / revTotal) * 100 : 0;
  const combinedAgainPct = revTotal > 0 ? (revAgain / revTotal) * 100 : 0;

  const hardButtonMisuseWarning =
    revTotal >= 20 && combinedHardPct >= 25 && combinedAgainPct <= 6
      ? `Peringatan FSRS: Proporsi tombol "Hard" sangat tinggi (${combinedHardPct.toFixed(0)}%) sementara "Again" rendah (${combinedAgainPct.toFixed(0)}%). Pada FSRS, menekan Hard saat sebenarnya lupa akan merusak kurva stabilitas memori.`
      : null;

  return { groups: [learning, young, mature], hardButtonMisuseWarning };
}

/* 8. Intervals, Stability, Difficulty, Retrievability Histograms */
function bucketValues(
  values: number[],
  defs: Array<{ label: string; min: number; max: number }>
) {
  const counts = defs.map(d => ({ label: d.label, count: 0 }));
  for (const v of values) {
    for (let i = 0; i < defs.length; i++) {
      const d = defs[i];
      if (v >= d.min && v < d.max) {
        counts[i].count++;
        break;
      }
    }
  }
  return counts;
}

export function computeIntervalsAndMemoryState(
  cards: Card[],
  preset: DeckPreset,
  now = new Date()
) {
  const f = buildFsrsInstance(preset);
  const reviewed = cards.filter(c => !c.deletedAt && c.reps > 0 && c.queue !== 'suspended');
  const intervals = reviewed.filter(c => c.state === 'Review').map(c => c.interval).sort((a, b) => a - b);
  const stabilities = reviewed.map(c => Math.max(0.1, c.stability || c.interval || 0.5));
  const difficulties = reviewed.map(c => Math.min(10, Math.max(1, c.difficulty || 5)));
  const retrievabilities = reviewed.map(c => {
    if (c.state === 'New' || c.reps === 0 || c.stability <= 0) {
      return 1;
    }
    try {
      const val = f.get_retrievability(toTsFsrsCard(c), now, false);
      return Number.isFinite(val) ? val : 0.9;
    } catch {
      return 0.9;
    }
  });

  const medianDays = intervals.length > 0 ? intervals[Math.floor(intervals.length / 2)] : 0;
  const p95Days =
    intervals.length > 0 ? intervals[Math.min(intervals.length - 1, Math.floor(intervals.length * 0.95))] : 0;
  const maxDays = intervals.length > 0 ? intervals[intervals.length - 1] : 0;

  const avgStability =
    stabilities.length > 0 ? stabilities.reduce((a, b) => a + b, 0) / stabilities.length : 0;
  const avgDifficulty =
    difficulties.length > 0 ? difficulties.reduce((a, b) => a + b, 0) / difficulties.length : 0;
  const sumR = retrievabilities.reduce((a, b) => a + b, 0);
  const avgRetrievabilityPct =
    retrievabilities.length > 0 ? (sumR / retrievabilities.length) * 100 : 0;

  return {
    reviewedCount: reviewed.length,
    medianDays: Math.round(medianDays),
    p95Days: Math.round(p95Days),
    maxDays: Math.round(maxDays),
    avgStability: Number(avgStability.toFixed(1)),
    avgDifficulty: Number(avgDifficulty.toFixed(1)),
    avgRetrievabilityPct: Number(avgRetrievabilityPct.toFixed(1)),
    estimatedKnowledgeRetained: Math.round(sumR),
    intervalHistogram: bucketValues(intervals, [
      { label: '1–3h', min: 0, max: 4 },
      { label: '4–7h', min: 4, max: 8 },
      { label: '8–14h', min: 8, max: 15 },
      { label: '15–21h', min: 15, max: 22 },
      { label: '22–60h', min: 22, max: 61 },
      { label: '61–180h', min: 61, max: 181 },
      { label: '181–365h', min: 181, max: 366 },
      { label: '>365h', min: 366, max: Infinity },
    ]),
    stabilityHistogram: bucketValues(stabilities, [
      { label: '<1h', min: 0, max: 1 },
      { label: '1–3h', min: 1, max: 3 },
      { label: '3–7h', min: 3, max: 7 },
      { label: '7–21h', min: 7, max: 21 },
      { label: '21–60h', min: 21, max: 60 },
      { label: '60–180h', min: 60, max: 180 },
      { label: '>180h', min: 180, max: Infinity },
    ]),
    difficultyHistogram: bucketValues(difficulties, [
      { label: '1–2', min: 0, max: 2 },
      { label: '2–4', min: 2, max: 4 },
      { label: '4–6', min: 4, max: 6 },
      { label: '6–8', min: 6, max: 8 },
      { label: '8–10', min: 8, max: 10.1 },
    ]),
    retrievabilityHistogram: bucketValues(
      retrievabilities.map(r => r * 100),
      [
        { label: '<60%', min: 0, max: 60 },
        { label: '60–70%', min: 60, max: 70 },
        { label: '70–80%', min: 70, max: 80 },
        { label: '80–90%', min: 80, max: 90 },
        { label: '90–95%', min: 90, max: 95 },
        { label: '95–100%', min: 95, max: 101 },
      ]
    ),
  };
}

/* 9. Hourly Performance & Fatigue */
export function computeHourlyPerformance(revlogInWindow: RevlogEntry[]) {
  const bins = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, '0')}:00`,
    totalReviews: 0,
    reviewCount: 0,
    reviewPassed: 0,
    durationSum: 0,
    durationCount: 0,
  }));

  for (const r of revlogInWindow) {
    const h = new Date(r.reviewedAt).getHours();
    const b = bins[h];
    if (!b) continue;
    b.totalReviews++;
    if (r.reviewType === 'review') {
      b.reviewCount++;
      if (r.rating >= 2) b.reviewPassed++;
    }
    if (r.durationMs > 0) {
      b.durationSum += r.durationMs;
      b.durationCount++;
    }
  }

  const series = bins.map(b => ({
    hour: b.hour,
    label: b.label,
    totalReviews: b.totalReviews,
    reviewCount: b.reviewCount,
    trueRetentionPct:
      b.reviewCount > 0 ? Number(((b.reviewPassed / b.reviewCount) * 100).toFixed(1)) : null,
    avgSecPerCard:
      b.durationCount > 0 ? Number((b.durationSum / b.durationCount / 1000).toFixed(1)) : null,
  }));

  const eligible = series.filter(s => s.reviewCount >= 5 && s.trueRetentionPct !== null);
  const golden =
    eligible.length > 0
      ? eligible.reduce((best, cur) => {
          const sBest = (best.trueRetentionPct || 0) * Math.log1p(best.reviewCount);
          const sCur = (cur.trueRetentionPct || 0) * Math.log1p(cur.reviewCount);
          return sCur > sBest ? cur : best;
        })
      : null;

  const fatigue =
    eligible.length > 1
      ? eligible.reduce((worst, cur) =>
          (cur.trueRetentionPct || 100) < (worst.trueRetentionPct || 100) ? cur : worst
        )
      : null;

  return {
    series,
    goldenHourLabel: golden ? `${golden.label} (${golden.trueRetentionPct}%)` : null,
    fatigueHourLabel: fatigue ? `${fatigue.label} (${fatigue.trueRetentionPct}%)` : null,
  };
}

/* 10. Empirical vs Predicted Forgetting Curve */
export function computeForgettingCurve(revlogInWindow: RevlogEntry[]) {
  const defs = [
    { bucket: '1h', min: 0, max: 1.5 },
    { bucket: '2–3h', min: 1.5, max: 4 },
    { bucket: '4–7h', min: 4, max: 8 },
    { bucket: '8–14h', min: 8, max: 15 },
    { bucket: '15–30h', min: 15, max: 31 },
    { bucket: '31–60h', min: 31, max: 61 },
    { bucket: '61–120h', min: 61, max: 121 },
    { bucket: '>120h', min: 121, max: Infinity },
  ];

  const stats = defs.map(d => ({
    bucket: d.bucket,
    sampleSize: 0,
    passed: 0,
    predSum: 0,
  }));

  for (const r of revlogInWindow) {
    if (r.reviewType !== 'review') continue;
    const ivl = r.intervalBefore || 1;
    for (let i = 0; i < defs.length; i++) {
      if (ivl >= defs[i].min && ivl < defs[i].max) {
        stats[i].sampleSize++;
        if (r.rating >= 2) stats[i].passed++;
        stats[i].predSum += r.retrievability > 0 ? r.retrievability : 0.9;
        break;
      }
    }
  }

  return stats
    .filter(s => s.sampleSize > 0)
    .map(s => ({
      bucket: s.bucket,
      sampleSize: s.sampleSize,
      empiricalRecallPct: Number(((s.passed / s.sampleSize) * 100).toFixed(1)),
      predictedRecallPct: Number(((s.predSum / s.sampleSize) * 100).toFixed(1)),
    }));
}

/* 11. Leech & Weak-Point Radar */
export function computeWeakPointRadar(
  cards: Card[],
  notes: Note[],
  decks: Deck[],
  revlogInWindow: RevlogEntry[]
) {
  const notesMap = new Map(notes.map(n => [n.id, n]));
  const decksMap = new Map(decks.map(d => [d.id, d]));

  const cardPreview = (c: Card) => {
    const f = notesMap.get(c.noteId)?.fields || {};
    return f.Front || f.Text || f.Word || f.Pattern || f.Header || '(kosong)';
  };

  const topLeeches = cards
    .filter(c => !c.deletedAt && c.queue !== 'suspended' && c.lapses > 0)
    .sort((a, b) => b.lapses - a.lapses || b.difficulty - a.difficulty)
    .slice(0, 8)
    .map(c => ({
      card: c,
      note: notesMap.get(c.noteId),
      deckName: decksMap.get(c.deckId)?.name || '-',
      preview: cardPreview(c),
    }));

  const durByCard = new Map<string, { sum: number; count: number }>();
  for (const r of revlogInWindow) {
    if (r.durationMs <= 0) continue;
    const prev = durByCard.get(r.cardId) || { sum: 0, count: 0 };
    prev.sum += r.durationMs;
    prev.count++;
    durByCard.set(r.cardId, prev);
  }

  const activeCardsMap = new Map(cards.filter(c => !c.deletedAt).map(c => [c.id, c]));
  const slowestCards = Array.from(durByCard.entries())
    .filter(([, s]) => s.count >= 2)
    .map(([cid, s]) => ({ cid, avgMs: s.sum / s.count, count: s.count }))
    .sort((a, b) => b.avgMs - a.avgMs)
    .slice(0, 8)
    .map(item => {
      const c = activeCardsMap.get(item.cid);
      return c
        ? {
            card: c,
            deckName: decksMap.get(c.deckId)?.name || '-',
            preview: cardPreview(c),
            avgSeconds: Number((item.avgMs / 1000).toFixed(1)),
            count: item.count,
          }
        : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const deckRet = new Map<string, { total: number; passed: number }>();
  for (const r of revlogInWindow) {
    if (r.reviewType !== 'review' || !r.deckId) continue;
    const prev = deckRet.get(r.deckId) || { total: 0, passed: 0 };
    prev.total++;
    if (r.rating >= 2) prev.passed++;
    deckRet.set(r.deckId, prev);
  }

  const weakestDecks = Array.from(deckRet.entries())
    .filter(([, s]) => s.total >= 3)
    .map(([did, s]) => ({
      deckId: did,
      deckName: decksMap.get(did)?.name || did,
      retentionPct: Number(((s.passed / s.total) * 100).toFixed(1)),
      reviewCount: s.total,
    }))
    .sort((a, b) => a.retentionPct - b.retentionPct)
    .slice(0, 6);

  return { topLeeches, slowestCards, weakestDecks };
}
