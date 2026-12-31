import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { default_w } from 'ts-fsrs';
import { optimizeFsrsFromRevlog, simulateFsrsWorkload } from '../src/engine/fsrsLab';
import { DEFAULT_PRESET } from '../src/db/defaults';
import type { Card, DeckPreset, RevlogEntry, RevlogRating } from '../src/types/anki';

const DAY_MS = 86_400_000;

function makeCard(i: number, nowMs: number): Card {
  return {
    id: `c-${i}`,
    noteId: `n-${i}`,
    deckId: 'd-1',
    templateOrd: 0,
    state: 'Review',
    queue: 'review',
    flags: 0,
    due: nowMs + ((i % 15) + 1) * DAY_MS,
    interval: 7 + (i % 20),
    easeFactor: 2.5,
    stability: 10 + (i % 25),
    difficulty: 4 + (i % 5),
    reps: 4,
    lapses: i % 3,
    stepIndex: 0,
    lastReviewedAt: nowMs - 3 * DAY_MS,
    createdAt: nowMs - 30 * DAY_MS,
    updatedAt: nowMs - 3 * DAY_MS,
  };
}

function makeRevlogSequences(
  cardCount: number,
  reviewsPerCard: number,
  baseMs = 1_750_000_000_000
): RevlogEntry[] {
  const logs: RevlogEntry[] = [];
  let seqId = 0;
  for (let c = 0; c < cardCount; c++) {
    let ts = baseMs + c * 60_000;
    for (let r = 0; r < reviewsPerCard; r++) {
      const rating: RevlogRating = r === 0 ? 3 : (c + r) % 7 === 0 ? 1 : 3;
      logs.push({
        id: `rev-${seqId++}`,
        cardId: `card-${c}`,
        noteId: `note-${c}`,
        deckId: 'd-1',
        reviewedAt: ts,
        rating,
        reviewType: r === 0 ? 'learn' : 'review',
        durationMs: 4500,
        intervalBefore: r === 0 ? 0 : r * 4,
        intervalAfter: (r + 1) * 4,
        stabilityBefore: r === 0 ? 0 : r * 4,
        stabilityAfter: (r + 1) * 4,
        difficultyBefore: 5,
        difficultyAfter: 5,
        retrievability: 0.88,
        stateBefore: r === 0 ? 'New' : 'Review',
        stateAfter: 'Review',
        updatedAt: ts,
      });
      ts += (r + 1) * 3 * DAY_MS;
    }
  }
  return logs;
}

describe('simulateFsrsWorkload', () => {
  it('produces deterministic output for identical inputs and matches horizon length', () => {
    const nowMs = Date.now();
    const cards = Array.from({ length: 40 }, (_, i) => makeCard(i, nowMs));
    const preset: DeckPreset = { ...DEFAULT_PRESET, fsrsParameters: [...default_w] };

    const a = simulateFsrsWorkload({
      cards,
      preset,
      newCardsPerDay: 10,
      desiredRetention: 0.88,
      horizonDays: 90,
      avgSecPerCard: 6,
    });
    const b = simulateFsrsWorkload({
      cards,
      preset,
      newCardsPerDay: 10,
      desiredRetention: 0.88,
      horizonDays: 90,
      avgSecPerCard: 6,
    });

    assert.equal(a.series.length, 90);
    assert.deepEqual(a, b);
    assert.ok(a.avgDailyReviews > 0);
    assert.ok(a.peakDailyReviews >= a.avgDailyReviews);
    assert.ok(a.avgMinutesPerDay > 0);
    assert.ok(a.projectedMatureCount >= 0);
  });

  it('handles empty card pool cleanly with 0 and positive newCardsPerDay', () => {
    const preset: DeckPreset = { ...DEFAULT_PRESET };

    const idle = simulateFsrsWorkload({
      cards: [],
      preset,
      newCardsPerDay: 0,
      desiredRetention: 0.88,
      horizonDays: 30,
    });
    assert.equal(idle.series.length, 30);
    assert.equal(idle.avgDailyReviews, 0);
    assert.equal(idle.peakDailyReviews, 0);
    assert.equal(idle.avgMinutesPerDay, 0);
    assert.equal(idle.projectedMatureCount, 0);

    const active = simulateFsrsWorkload({
      cards: [],
      preset,
      newCardsPerDay: 15,
      desiredRetention: 0.9,
      horizonDays: 30,
    });
    assert.equal(active.series.length, 30);
    assert.equal(active.series[0].newCards, 15);
    assert.ok(active.avgDailyReviews >= 15);
  });

  it('scales cleanly above MAX_POOL (1000 active cards) and increases workload at higher desiredRetention', () => {
    const nowMs = Date.now();
    const cards = Array.from({ length: 1500 }, (_, i) => makeCard(i, nowMs));
    const preset: DeckPreset = { ...DEFAULT_PRESET };

    const lowRet = simulateFsrsWorkload({
      cards,
      preset,
      newCardsPerDay: 10,
      desiredRetention: 0.80,
      horizonDays: 180,
    });
    const highRet = simulateFsrsWorkload({
      cards,
      preset,
      newCardsPerDay: 10,
      desiredRetention: 0.95,
      horizonDays: 180,
    });

    assert.equal(lowRet.series.length, 180);
    assert.equal(highRet.series.length, 180);
    assert.ok(highRet.avgDailyReviews > lowRet.avgDailyReviews);
  });
});

describe('optimizeFsrsFromRevlog', () => {
  it('returns insufficient-data fallback when totalTransitions < 20', () => {
    // 19 cards x 2 reviews = 19 transitions (< 20)
    const revlog = makeRevlogSequences(19, 2);
    const preset: DeckPreset = {
      ...DEFAULT_PRESET,
      fsrsParameters: [...default_w],
    };

    const res = optimizeFsrsFromRevlog(revlog, preset);
    assert.equal(res.sampleSize, 19);
    assert.equal(res.isHighConfidence, false);
    assert.equal(res.currentLogLoss, 0);
    assert.equal(res.optimizedLogLoss, 0);
    assert.equal(res.improvementPct, 0);
    assert.deepEqual(res.optimizedWeights, Array.from(default_w));
    assert.match(res.message, /19\/20/);
  });

  it('runs optimization at 20..99 transitions with isHighConfidence=false and >=100 with isHighConfidence=true', () => {
    const preset: DeckPreset = {
      ...DEFAULT_PRESET,
      fsrsParameters: [...default_w],
    };

    // 10 cards x 3 reviews = 20 transitions (threshold exact)
    const rev20 = makeRevlogSequences(10, 3);
    const res20 = optimizeFsrsFromRevlog(rev20, preset);
    assert.equal(res20.sampleSize, 20);
    assert.equal(res20.isHighConfidence, false);
    assert.ok(res20.currentLogLoss > 0);
    assert.ok(res20.optimizedLogLoss <= res20.currentLogLoss);
    assert.equal(res20.optimizedWeights.length, default_w.length);

    // 34 cards x 4 reviews = 102 transitions (>= 100)
    const rev102 = makeRevlogSequences(34, 4);
    const res102 = optimizeFsrsFromRevlog(rev102, preset);
    assert.equal(res102.sampleSize, 102);
    assert.equal(res102.isHighConfidence, true);
    assert.ok(res102.currentLogLoss > 0);
    assert.ok(res102.optimizedLogLoss <= res102.currentLogLoss);
    assert.equal(res102.optimizedWeights.length, default_w.length);
  });

  it('never mutates input currentPreset or revlog entries/order', () => {
    // Deliberately unsorted revlog order
    const revlog = makeRevlogSequences(12, 3).reverse();
    const revlogSnapshot = JSON.stringify(revlog);

    const preset: DeckPreset = {
      ...DEFAULT_PRESET,
      fsrsParameters: [...default_w],
    };
    const presetSnapshot = JSON.stringify(preset);

    const res = optimizeFsrsFromRevlog(revlog, preset);
    assert.equal(res.sampleSize, 24);
    assert.equal(JSON.stringify(preset), presetSnapshot);
    assert.equal(JSON.stringify(revlog), revlogSnapshot);
    assert.notEqual(res.optimizedWeights, preset.fsrsParameters);
  });
});
