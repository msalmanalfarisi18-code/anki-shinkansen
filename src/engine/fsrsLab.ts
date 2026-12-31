import {
  createEmptyCard,
  default_w,
  fsrs,
  generatorParameters,
  Rating,
  State,
  type Card as FsrsCard,
  type Grade,
} from 'ts-fsrs';
import type { Card, DeckPreset, RevlogEntry } from '../types/anki';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface WorkloadSimPoint {
  day: number;
  label: string;
  dueReviews: number;
  newCards: number;
  totalReviews: number;
  estMinutes: number;
}

export interface WorkloadSimResult {
  series: WorkloadSimPoint[];
  avgDailyReviews: number;
  peakDailyReviews: number;
  avgMinutesPerDay: number;
  projectedMatureCount: number;
}

export function simulateFsrsWorkload(params: {
  cards: Card[];
  preset: DeckPreset;
  newCardsPerDay: number;
  desiredRetention: number;
  horizonDays: 30 | 90 | 180 | 365;
  avgSecPerCard?: number;
}): WorkloadSimResult {
  const { cards, preset, newCardsPerDay, desiredRetention, horizonDays } = params;
  const avgSec = Math.max(2, params.avgSecPerCard || 6.5);
  const rand = mulberry32(42 + Math.round(desiredRetention * 1000) + newCardsPerDay);

  const hasValidW =
    Array.isArray(preset.fsrsParameters) && preset.fsrsParameters.length === default_w.length;
  const f = fsrs(
    generatorParameters({
      request_retention: Math.min(0.97, Math.max(0.7, desiredRetention)),
      enable_fuzz: false,
      enable_short_term: false,
      ...(hasValidW ? { w: preset.fsrsParameters } : {}),
    })
  );

  const nowMs = Date.now();
  const baseDay = new Date(nowMs);
  baseDay.setHours(12, 0, 0, 0);

  const activeReviewed = cards.filter(
    c => !c.deletedAt && c.queue !== 'suspended' && c.reps > 0 && c.stability > 0
  );
  // Cap pool at 1000 for instant slider interactivity; scale outputs proportionally if larger
  const MAX_POOL = 1000;
  const scaleFactor = activeReviewed.length > MAX_POOL ? activeReviewed.length / MAX_POOL : 1;
  const sampleCards =
    activeReviewed.length > MAX_POOL
      ? activeReviewed.filter((_, i) => i % Math.ceil(scaleFactor) === 0).slice(0, MAX_POOL)
      : activeReviewed;

  interface SimCard {
    dueDay: number;
    fsrsCard: FsrsCard;
  }

  const simPool: SimCard[] = sampleCards.map(c => {
    const dueOffset = Math.max(0, Math.round((c.due - nowMs) / 86_400_000));
    const empty = createEmptyCard(baseDay);
    return {
      dueDay: dueOffset,
      fsrsCard: {
        ...empty,
        due: new Date(baseDay.getTime() + dueOffset * 86_400_000),
        stability: Math.max(0.1, c.stability),
        difficulty: Math.min(10, Math.max(1, c.difficulty || 5)),
        scheduled_days: Math.max(1, Math.round(c.interval || 1)),
        reps: c.reps,
        lapses: c.lapses,
        state: State.Review,
        last_review: c.lastReviewedAt
          ? new Date(c.lastReviewedAt)
          : new Date(baseDay.getTime() - Math.max(1, c.interval || 1) * 86_400_000),
      },
    };
  });

  const series: WorkloadSimPoint[] = [];
  const capNewPool = Math.min(newCardsPerDay, 40);
  const newScale = newCardsPerDay > 0 && capNewPool > 0 ? newCardsPerDay / capNewPool : 1;

  for (let day = 0; day < horizonDays; day++) {
    const simDate = new Date(baseDay.getTime() + day * 86_400_000);
    let dueReviews = 0;

    for (const sc of simPool) {
      if (sc.dueDay <= day) {
        dueReviews += scaleFactor;
        const r = f.get_retrievability(sc.fsrsCard, simDate, false);
        const passed = rand() < (Number.isFinite(r) ? r : desiredRetention);
        const next = f.next(sc.fsrsCard, simDate, passed ? Rating.Good : Rating.Again).card;
        sc.fsrsCard = next;
        const nextOffset = Math.max(1, Math.round((next.due.getTime() - simDate.getTime()) / 86_400_000));
        sc.dueDay = day + nextOffset;
      }
    }

    // Introduce new cards
    for (let n = 0; n < capNewPool; n++) {
      const empty = createEmptyCard(simDate);
      const next = f.next(empty, simDate, Rating.Good).card;
      const nextOffset = Math.max(1, Math.round((next.due.getTime() - simDate.getTime()) / 86_400_000));
      if (simPool.length < 2500) {
        simPool.push({ dueDay: day + nextOffset, fsrsCard: next });
      }
    }

    const totalNew = Math.round(capNewPool * newScale);
    const totalDue = Math.round(dueReviews);
    const totalReviews = totalDue + totalNew;
    series.push({
      day: day + 1,
      label: `H+${day + 1}`,
      dueReviews: totalDue,
      newCards: totalNew,
      totalReviews,
      estMinutes: Number(((totalReviews * avgSec) / 60).toFixed(1)),
    });
  }

  const totalAll = series.reduce((a, b) => a + b.totalReviews, 0);
  const peakDailyReviews = Math.max(0, ...series.map(s => s.totalReviews));
  const avgDailyReviews = Number((totalAll / Math.max(1, series.length)).toFixed(1));
  const avgMinutesPerDay = Number(((avgDailyReviews * avgSec) / 60).toFixed(1));
  const projectedMatureCount = Math.round(
    simPool.filter(sc => sc.fsrsCard.stability >= 21).length * scaleFactor
  );

  return {
    series,
    avgDailyReviews,
    peakDailyReviews,
    avgMinutesPerDay,
    projectedMatureCount,
  };
}

export interface FsrsOptimizationResult {
  sampleSize: number;
  isHighConfidence: boolean;
  currentLogLoss: number;
  optimizedLogLoss: number;
  currentRmse: number;
  optimizedRmse: number;
  improvementPct: number;
  optimizedWeights: number[];
  message: string;
}

function evaluateWeightsLoss(
  sequences: RevlogEntry[][],
  weights: number[],
  desiredRetention: number
): { logLoss: number; rmse: number; n: number } {
  const f = fsrs(
    generatorParameters({
      request_retention: Math.min(0.97, Math.max(0.7, desiredRetention)),
      enable_fuzz: false,
      enable_short_term: false,
      w: weights,
    })
  );

  let logLossSum = 0;
  let sqErrSum = 0;
  let n = 0;

  for (const seq of sequences) {
    let card = createEmptyCard(new Date(seq[0].reviewedAt));
    for (let i = 0; i < seq.length; i++) {
      const log = seq[i];
      const dt = new Date(log.reviewedAt);
      if (i > 0) {
        const predRaw = f.get_retrievability(card, dt, false);
        const p = Math.min(0.999, Math.max(0.001, Number.isFinite(predRaw) ? predRaw : 0.9));
        const y = log.rating >= 2 ? 1 : 0;
        logLossSum += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
        sqErrSum += (p - y) * (p - y);
        n++;
      }
      const grade = Math.min(4, Math.max(1, log.rating)) as Grade;
      card = f.next(card, dt, grade).card;
    }
  }

  if (n === 0) return { logLoss: 0, rmse: 0, n: 0 };
  return {
    logLoss: logLossSum / n,
    rmse: Math.sqrt(sqErrSum / n),
    n,
  };
}

/**
 * Evaluates current FSRS weights against empirical `revlog` and runs lightweight
 * bounded coordinate-descent optimization. Safe: NEVER mutates existing card due dates.
 */
export function optimizeFsrsFromRevlog(
  revlog: RevlogEntry[],
  currentPreset: DeckPreset
): FsrsOptimizationResult {
  const grouped = new Map<string, RevlogEntry[]>();
  for (const r of revlog) {
    const arr = grouped.get(r.cardId) || [];
    arr.push(r);
    grouped.set(r.cardId, arr);
  }

  const sequences: RevlogEntry[][] = [];
  let totalTransitions = 0;
  for (const arr of grouped.values()) {
    if (arr.length < 2) continue;
    arr.sort((a, b) => a.reviewedAt - b.reviewedAt);
    sequences.push(arr);
    totalTransitions += arr.length - 1;
  }

  const baseWeights =
    Array.isArray(currentPreset.fsrsParameters) &&
    currentPreset.fsrsParameters.length === default_w.length
      ? [...currentPreset.fsrsParameters]
      : [...default_w];

  if (totalTransitions < 20) {
    return {
      sampleSize: totalTransitions,
      isHighConfidence: false,
      currentLogLoss: 0,
      optimizedLogLoss: 0,
      currentRmse: 0,
      optimizedRmse: 0,
      improvementPct: 0,
      optimizedWeights: baseWeights,
      message: `Data belum cukup (${totalTransitions}/20 transisi review). Tetap gunakan bobot default FSRS-5 sampai Anda memiliki minimal 20–100 review berurutan.`,
    };
  }

  const baseEval = evaluateWeightsLoss(sequences, baseWeights, currentPreset.desiredRetention);
  let bestWeights = [...baseWeights];
  let bestEval = baseEval;

  // Bounded coordinate-descent tuning on key initial stability / difficulty / growth weights
  const tunable = [
    { idx: 0, step: 0.15, min: 0.05, max: 2.0 },
    { idx: 1, step: 0.4, min: 0.2, max: 5.0 },
    { idx: 2, step: 0.8, min: 0.5, max: 12.0 },
    { idx: 3, step: 2.0, min: 2.0, max: 35.0 },
    { idx: 4, step: 0.4, min: 2.0, max: 9.0 },
    { idx: 8, step: 0.15, min: 0.4, max: 3.0 },
    { idx: 11, step: 0.2, min: 0.5, max: 4.0 },
  ];

  for (const t of tunable) {
    for (const dir of [-1, 1]) {
      const candidate = [...bestWeights];
      candidate[t.idx] = Number(
        Math.min(t.max, Math.max(t.min, candidate[t.idx] + dir * t.step)).toFixed(4)
      );
      const ev = evaluateWeightsLoss(sequences, candidate, currentPreset.desiredRetention);
      if (ev.logLoss < bestEval.logLoss) {
        bestEval = ev;
        bestWeights = candidate;
      }
    }
  }

  const improvementPct =
    baseEval.logLoss > 0
      ? Number((((baseEval.logLoss - bestEval.logLoss) / baseEval.logLoss) * 100).toFixed(2))
      : 0;

  const isHighConfidence = totalTransitions >= 100;
  return {
    sampleSize: totalTransitions,
    isHighConfidence,
    currentLogLoss: Number(baseEval.logLoss.toFixed(4)),
    optimizedLogLoss: Number(bestEval.logLoss.toFixed(4)),
    currentRmse: Number(baseEval.rmse.toFixed(4)),
    optimizedRmse: Number(bestEval.rmse.toFixed(4)),
    improvementPct: Math.max(0, improvementPct),
    optimizedWeights: bestWeights,
    message: isHighConfidence
      ? `Evaluasi selesai pada ${totalTransitions} transisi review. Penerapan bobot hanya memengaruhi review berikutnya (tidak mengacak jatuh tempo lama).`
      : `Evaluasi awal pada ${totalTransitions} transisi review (disarankan ≥100 untuk akurasi tinggi). Bobot aman diterapkan tanpa mengacak jadwal lama.`,
  };
}
