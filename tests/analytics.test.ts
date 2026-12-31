import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAnswerButtons,
  computeCardMaturity,
  computeForgettingCurve,
  computeFutureDueForecast,
  computeHeatmapAndStreak,
  computeHourlyPerformance,
  computeIntervalsAndMemoryState,
  computeReviewHistorySeries,
  computeTodayPulse,
  computeTrueRetentionMatrix,
  computeWeakPointRadar,
  filterAnalyticsScope,
} from '../src/engine/analytics';
import { DEFAULT_PRESET } from '../src/db/defaults';
import type { Card, Deck, DeckPreset, Note, RevlogEntry } from '../src/types/anki';

const DAY_MS = 86_400_000;

function localMs(year: number, month: number, day: number, hour = 12, min = 0): number {
  return new Date(year, month - 1, day, hour, min, 0, 0).getTime();
}

function makeDeck(overrides: Partial<Deck> & { id: string; name: string }): Deck {
  return {
    description: '',
    presetId: DEFAULT_PRESET.id,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> & { id: string }): Note {
  return {
    guid: `guid-${overrides.id}`,
    noteTypeId: 'nt-basic',
    fields: { Front: `Front ${overrides.id}`, Back: `Back ${overrides.id}` },
    tags: [],
    mediaRefs: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeCard(
  overrides: Partial<Card> & { id: string; noteId: string; deckId: string }
): Card {
  return {
    templateOrd: 0,
    state: 'Review',
    queue: 'review',
    flags: 0,
    due: 1,
    interval: 10,
    easeFactor: 2.5,
    stability: 10,
    difficulty: 5,
    reps: 3,
    lapses: 0,
    stepIndex: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeRevlog(
  overrides: Partial<RevlogEntry> & {
    id: string;
    cardId: string;
    reviewedAt: number;
  }
): RevlogEntry {
  return {
    noteId: 'n1',
    deckId: 'd1',
    rating: 3,
    reviewType: 'review',
    durationMs: 5000,
    intervalBefore: 10,
    intervalAfter: 20,
    stabilityBefore: 10,
    stabilityAfter: 20,
    difficultyBefore: 5,
    difficultyAfter: 5,
    retrievability: 0.9,
    stateBefore: 'Review',
    stateAfter: 'Review',
    updatedAt: overrides.reviewedAt,
    ...overrides,
  };
}

describe('filterAnalyticsScope', () => {
  it('filters hierarchical Parent::Child decks, case-insensitive hierarchical tags, timeframe window, and deleted records', () => {
    const nowMs = localMs(2026, 5, 20, 14, 0);
    const decks: Deck[] = [
      makeDeck({ id: 'd-parent', name: 'Japanese' }),
      makeDeck({ id: 'd-child', name: 'Japanese::Kanji' }),
      makeDeck({ id: 'd-sibling', name: 'JapanesePlus' }),
      makeDeck({ id: 'd-deleted', name: 'Japanese::Deleted', deletedAt: 100 }),
    ];
    const notes: Note[] = [
      makeNote({ id: 'n1', tags: ['JLPT::N3'] }),
      makeNote({ id: 'n2', tags: ['jlpt::n3::verb'] }),
      makeNote({ id: 'n3', tags: ['jlpt::n2'] }),
      makeNote({ id: 'n4', tags: ['jlpt::n3'], deletedAt: 100 }),
    ];
    const cards: Card[] = [
      makeCard({ id: 'c1', noteId: 'n1', deckId: 'd-parent' }),
      makeCard({ id: 'c2', noteId: 'n2', deckId: 'd-child' }),
      makeCard({ id: 'c3', noteId: 'n3', deckId: 'd-child' }),
      makeCard({ id: 'c4', noteId: 'n1', deckId: 'd-sibling' }),
      makeCard({ id: 'c5', noteId: 'n1', deckId: 'd-deleted' }),
      makeCard({ id: 'c6', noteId: 'n4', deckId: 'd-parent' }),
      makeCard({ id: 'c7', noteId: 'n1', deckId: 'd-parent', deletedAt: 100 }),
    ];
    const revlog: RevlogEntry[] = [
      makeRevlog({ id: 'r1', cardId: 'c1', noteId: 'n1', deckId: 'd-parent', reviewedAt: nowMs - 5 * DAY_MS }),
      makeRevlog({ id: 'r2', cardId: 'c2', noteId: 'n2', deckId: 'd-child', reviewedAt: nowMs - 45 * DAY_MS }),
      makeRevlog({ id: 'r3', cardId: 'c3', noteId: 'n3', deckId: 'd-child', reviewedAt: nowMs - 2 * DAY_MS }),
      makeRevlog({ id: 'r4', cardId: 'c4', noteId: 'n1', deckId: 'd-sibling', reviewedAt: nowMs - 1 * DAY_MS }),
    ];

    const scoped30 = filterAnalyticsScope({
      decks,
      cards,
      notes,
      revlog,
      deckId: 'd-parent',
      tag: 'jlpt::n3',
      timeframeDays: 30,
      nowMs,
    });

    assert.deepEqual(
      scoped30.scopedDecks.map(d => d.id),
      ['d-parent', 'd-child']
    );
    assert.deepEqual(
      scoped30.scopedCards.map(c => c.id),
      ['c1', 'c2']
    );
    assert.deepEqual(
      scoped30.scopedRevlogAllTime.map(r => r.id),
      ['r1', 'r2']
    );
    assert.deepEqual(
      scoped30.scopedRevlogInWindow.map(r => r.id),
      ['r1']
    );

    const scopedAll = filterAnalyticsScope({
      decks,
      cards,
      notes,
      revlog,
      deckId: 'd-parent',
      tag: 'jlpt::n3',
      timeframeDays: 'all',
      nowMs,
    });
    assert.deepEqual(
      scopedAll.scopedRevlogInWindow.map(r => r.id),
      ['r1', 'r2']
    );
  });
});

describe('computeTodayPulse', () => {
  it('respects Anki rolloverHour boundary and computes speed, pass rate, new cards, and remaining due', () => {
    const nowMs = localMs(2026, 5, 15, 10, 0);
    const cards: Card[] = [
      makeCard({ id: 'c1', noteId: 'n1', deckId: 'd1', state: 'New', queue: 'new', reps: 0, due: nowMs + DAY_MS }),
      makeCard({ id: 'c2', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'review', due: nowMs - 1000 }),
      makeCard({ id: 'c3', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'review', due: nowMs + DAY_MS }),
      makeCard({ id: 'c4', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'suspended', due: nowMs - 1000 }),
      makeCard({ id: 'c5', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'userBuried', due: nowMs - 1000 }),
      makeCard({ id: 'c6', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'schedBuried', due: nowMs - 1000 }),
      makeCard({ id: 'c7', noteId: 'n1', deckId: 'd1', state: 'New', queue: 'new', deletedAt: 1 }),
    ];

    const revlog: RevlogEntry[] = [
      // 03:30 AM local belongs to previous study day when rolloverHour = 4
      makeRevlog({ id: 'prev-day', cardId: 'c3', reviewedAt: localMs(2026, 5, 15, 3, 30), durationMs: 10_000 }),
      // 04:05 AM local belongs to today
      makeRevlog({
        id: 't1',
        cardId: 'c1',
        reviewedAt: localMs(2026, 5, 15, 4, 5),
        rating: 3,
        durationMs: 4000,
        stateBefore: 'New',
      }),
      makeRevlog({
        id: 't2',
        cardId: 'c1',
        reviewedAt: localMs(2026, 5, 15, 4, 15),
        rating: 1,
        durationMs: 8000,
        stateBefore: 'New',
      }),
      makeRevlog({
        id: 't3',
        cardId: 'c2',
        reviewedAt: localMs(2026, 5, 15, 9, 0),
        rating: 4,
        durationMs: 6000,
        stateBefore: 'Review',
      }),
    ];

    const pulse = computeTodayPulse(cards, revlog, 4, nowMs);
    assert.equal(pulse.todayReviews, 3);
    assert.equal(pulse.againCount, 1);
    assert.equal(pulse.passRatePct, 67);
    assert.equal(pulse.avgSecondsPerCard, 6);
    assert.equal(pulse.todayMinutes, 0.3);
    assert.equal(pulse.newStudiedToday, 1); // deduplicated by cardId
    assert.equal(pulse.remainingDueNow, 2); // c1 (New) + c2 (due <= nowMs)
    assert.equal(pulse.estimatedMinutesLeft, 0);

    const emptyPulse = computeTodayPulse([], [], 4, nowMs);
    assert.equal(emptyPulse.todayReviews, 0);
    assert.equal(emptyPulse.avgSecondsPerCard, 6);
    assert.equal(emptyPulse.passRatePct, null);
  });
});

describe('computeTrueRetentionMatrix', () => {
  it('excludes learn/relearn/filtered logs, separates young (<21d) and mature (>=21d), and emits calibration notes', () => {
    const nowMs = localMs(2026, 5, 20, 15, 0);
    const logs: RevlogEntry[] = [];

    // 10 young review logs today: 8 passed, 2 failed
    for (let i = 0; i < 10; i++) {
      logs.push(
        makeRevlog({
          id: `y-${i}`,
          cardId: `cy-${i}`,
          reviewedAt: nowMs - i * 1000,
          reviewType: 'review',
          intervalBefore: 10,
          rating: i < 2 ? 1 : 3,
        })
      );
    }
    // 12 mature review logs 3 days ago: all passed
    for (let i = 0; i < 12; i++) {
      logs.push(
        makeRevlog({
          id: `m-${i}`,
          cardId: `cm-${i}`,
          reviewedAt: nowMs - 3 * DAY_MS - i * 1000,
          reviewType: 'review',
          intervalBefore: 21,
          rating: 3,
        })
      );
    }
    // Non-review entries that MUST be excluded from retention percentages
    logs.push(
      makeRevlog({ id: 'l1', cardId: 'cl1', reviewedAt: nowMs - 500, reviewType: 'learn', rating: 1 }),
      makeRevlog({ id: 'rl1', cardId: 'crl1', reviewedAt: nowMs - 500, reviewType: 'relearn', rating: 1 }),
      makeRevlog({ id: 'f1', cardId: 'cf1', reviewedAt: nowMs - 500, reviewType: 'filtered', rating: 1 })
    );
    // Older log (>30 days ago)
    logs.push(
      makeRevlog({
        id: 'old',
        cardId: 'cold',
        reviewedAt: nowMs - 40 * DAY_MS,
        reviewType: 'review',
        intervalBefore: 30,
        rating: 1,
      })
    );

    const matrix = computeTrueRetentionMatrix(logs, 0.88, 4, nowMs);
    assert.equal(matrix.targetPct, 88);
    assert.equal(matrix.rows.length, 4);

    const [today, week, month, allTime] = matrix.rows;
    assert.equal(today.youngTotal, 10);
    assert.equal(today.youngPassed, 8);
    assert.equal(today.youngPct, 80);
    assert.equal(today.matureTotal, 0);
    assert.equal(today.maturePct, null);

    assert.equal(week.totalCount, 22);
    assert.equal(week.totalPassed, 20);
    assert.equal(week.matureTotal, 12);
    assert.equal(week.maturePassed, 12);
    assert.equal(week.maturePct, 100);

    // 30d: 20/22 = 90.9%, diff = +2.9 -> aligned note
    assert.equal(month.totalCount, 22);
    assert.equal(month.totalPct, 90.9);
    assert.match(matrix.calibrationNote, /selaras/i);

    // All time includes old failure
    assert.equal(allTime.totalCount, 23);
    assert.equal(allTime.matureTotal, 13);

    // High target triggers below-target note; low target triggers above-target note
    const highTarget = computeTrueRetentionMatrix(logs, 0.97, 4, nowMs);
    assert.match(highTarget.calibrationNote, /di bawah target/i);

    const lowTarget = computeTrueRetentionMatrix(logs, 0.80, 4, nowMs);
    assert.match(lowTarget.calibrationNote, /di atas target/i);

    const insufficient = computeTrueRetentionMatrix(logs.slice(0, 5), 0.88, 4, nowMs);
    assert.match(insufficient.calibrationNote, /minimal 20/i);
  });
});

describe('computeFutureDueForecast', () => {
  it('groups overdue cards into backlog and splits young vs mature due across horizon', () => {
    const nowMs = localMs(2026, 5, 20, 12, 0);
    const todayStartMs = localMs(2026, 5, 20, 4, 0);
    const cards: Card[] = [
      makeCard({ id: 'overdue', noteId: 'n1', deckId: 'd1', state: 'Review', due: todayStartMs - 1000, interval: 15 }),
      makeCard({ id: 'today-y', noteId: 'n1', deckId: 'd1', state: 'Review', due: todayStartMs + 3600_000, interval: 5 }),
      makeCard({ id: 'd2-m', noteId: 'n1', deckId: 'd1', state: 'Review', due: todayStartMs + 2 * DAY_MS + 1000, interval: 21 }),
      makeCard({ id: 'beyond', noteId: 'n1', deckId: 'd1', state: 'Review', due: todayStartMs + 35 * DAY_MS, interval: 30 }),
      makeCard({ id: 'new-ignored', noteId: 'n1', deckId: 'd1', state: 'New', queue: 'new', due: todayStartMs }),
      makeCard({ id: 'susp-ignored', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'suspended', due: todayStartMs }),
    ];

    const res = computeFutureDueForecast(cards, 30, 4, nowMs);
    assert.equal(res.series.length, 31);
    assert.equal(res.backlogCount, 1);
    assert.equal(res.series[0].backlog, 1);
    assert.equal(res.series[0].youngDue, 1);
    assert.equal(res.series[0].total, 2);
    assert.equal(res.series[2].matureDue, 1);
    assert.equal(res.totalInHorizon, 3);
    assert.equal(res.peakDay, 'Hari ini');
    assert.equal(res.peakCount, 2);
    assert.equal(res.series[30].cumulative, 3);
  });
});

describe('computeHeatmapAndStreak', () => {
  it('computes 365 days, consecutive streaks anchored to today or yesterday, and breaks on missed days', () => {
    const nowMs = localMs(2026, 5, 20, 14, 0);

    // Streak anchored to yesterday (today has 0 reviews): -1, -2, -3 days; gap at -4; older run at -5..-9
    const logs: RevlogEntry[] = [
      makeRevlog({ id: 'y1', cardId: 'c1', reviewedAt: nowMs - 1 * DAY_MS }),
      makeRevlog({ id: 'y2', cardId: 'c1', reviewedAt: nowMs - 1 * DAY_MS + 1000 }),
      makeRevlog({ id: 'y3', cardId: 'c1', reviewedAt: nowMs - 2 * DAY_MS }),
      makeRevlog({ id: 'y4', cardId: 'c1', reviewedAt: nowMs - 3 * DAY_MS }),
      // gap at -4
      makeRevlog({ id: 'o1', cardId: 'c1', reviewedAt: nowMs - 5 * DAY_MS }),
      makeRevlog({ id: 'o2', cardId: 'c1', reviewedAt: nowMs - 6 * DAY_MS }),
      makeRevlog({ id: 'o3', cardId: 'c1', reviewedAt: nowMs - 7 * DAY_MS }),
      makeRevlog({ id: 'o4', cardId: 'c1', reviewedAt: nowMs - 8 * DAY_MS }),
      makeRevlog({ id: 'o5', cardId: 'c1', reviewedAt: nowMs - 9 * DAY_MS }),
    ];

    const res = computeHeatmapAndStreak(logs, 4, nowMs);
    assert.equal(res.days.length, 365);
    assert.equal(res.currentStreak, 3);
    assert.equal(res.longestStreak, 5);
    assert.equal(res.daysStudied, 8);
    assert.equal(res.maxDayCount, 2);
    assert.equal(res.avgPerStudiedDay, 1.1);

    // Missing both today and yesterday resets currentStreak to 0
    const broken = computeHeatmapAndStreak(
      logs.filter(l => l.reviewedAt < nowMs - 1.5 * DAY_MS),
      4,
      nowMs
    );
    assert.equal(broken.currentStreak, 0);
    assert.equal(broken.longestStreak, 5);
  });
});

describe('computeReviewHistorySeries', () => {
  it('aggregates daily buckets for 30d and weekly Monday-aligned buckets for 365d with minutes', () => {
    const mon = localMs(2026, 5, 18, 12, 0); // Monday
    const tue = localMs(2026, 5, 19, 12, 0); // Tuesday
    const logs: RevlogEntry[] = [
      makeRevlog({ id: 'r1', cardId: 'c1', reviewedAt: mon, reviewType: 'learn', durationMs: 30_000 }),
      makeRevlog({ id: 'r2', cardId: 'c2', reviewedAt: mon + 1000, reviewType: 'relearn', durationMs: 30_000 }),
      makeRevlog({ id: 'r3', cardId: 'c3', reviewedAt: tue, reviewType: 'filtered', durationMs: 60_000 }),
      makeRevlog({ id: 'r4', cardId: 'c4', reviewedAt: tue + 1000, reviewType: 'review', intervalBefore: 5, durationMs: 12_000 }),
      makeRevlog({ id: 'r5', cardId: 'c5', reviewedAt: tue + 2000, reviewType: 'review', intervalBefore: 25, durationMs: 18_000 }),
    ];

    const daily = computeReviewHistorySeries(logs, 30, 4);
    assert.equal(daily.length, 2);
    assert.equal(daily[0].learn, 1);
    assert.equal(daily[0].relearn, 1);
    assert.equal(daily[0].learnMin, 0.5);
    assert.equal(daily[1].filtered, 1);
    assert.equal(daily[1].young, 1);
    assert.equal(daily[1].mature, 1);

    const weekly = computeReviewHistorySeries(logs, 365, 4);
    assert.equal(weekly.length, 1);
    assert.equal(weekly[0].learn, 1);
    assert.equal(weekly[0].mature, 1);
    assert.equal(weekly[0].filteredMin, 1);
  });
});

describe('computeCardMaturity', () => {
  it('counts every lifecycle bucket and ignores deleted cards', () => {
    const cards: Card[] = [
      makeCard({ id: '1', noteId: 'n1', deckId: 'd1', state: 'New', queue: 'new' }),
      makeCard({ id: '2', noteId: 'n1', deckId: 'd1', state: 'Learning', queue: 'learning' }),
      makeCard({ id: '3', noteId: 'n1', deckId: 'd1', state: 'Relearning', queue: 'relearning' }),
      makeCard({ id: '4', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'review', interval: 20 }),
      makeCard({ id: '5', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'review', interval: 21 }),
      makeCard({ id: '6', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'suspended', interval: 50 }),
      makeCard({ id: '7', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'userBuried' }),
      makeCard({ id: '8', noteId: 'n1', deckId: 'd1', state: 'New', queue: 'schedBuried' }),
      makeCard({ id: '9', noteId: 'n1', deckId: 'd1', state: 'New', queue: 'new', deletedAt: 1 }),
    ];

    const m = computeCardMaturity(cards);
    assert.deepEqual(m, {
      newCount: 1,
      learningCount: 1,
      relearningCount: 1,
      youngCount: 1,
      matureCount: 1,
      suspendedCount: 1,
      buriedCount: 2,
      totalCount: 8,
    });
  });
});

describe('computeAnswerButtons', () => {
  it('detects hard-button misuse only when revTotal >= 20, hard >= 25%, and again <= 6%', () => {
    const baseMs = localMs(2026, 5, 10, 12, 0);
    const makeReviewBatch = (hard: number, again: number, good: number, easy = 0): RevlogEntry[] => {
      const out: RevlogEntry[] = [];
      let idx = 0;
      const push = (n: number, rating: 1 | 2 | 3 | 4) => {
        for (let i = 0; i < n; i++) {
          out.push(
            makeRevlog({
              id: `b-${idx++}`,
              cardId: 'c1',
              reviewedAt: baseMs + idx * 1000,
              reviewType: idx % 2 === 0 ? 'review' : 'review',
              intervalBefore: idx % 3 === 0 ? 30 : 5,
              rating,
            })
          );
        }
      };
      push(hard, 2);
      push(again, 1);
      push(good, 3);
      push(easy, 4);
      return out;
    };

    // 20 reviews: 6 Hard (30%), 1 Again (5%), 13 Good -> triggers warning
    const misuse = computeAnswerButtons(makeReviewBatch(6, 1, 13));
    assert.ok(misuse.hardButtonMisuseWarning !== null);
    assert.equal(misuse.groups.length, 3);

    // 19 reviews: below minimum sample threshold -> null
    const tooFew = computeAnswerButtons(makeReviewBatch(6, 0, 13));
    assert.equal(tooFew.hardButtonMisuseWarning, null);

    // 20 reviews: 6 Hard (30%), 2 Again (10% > 6%) -> null
    const enoughAgain = computeAnswerButtons(makeReviewBatch(6, 2, 12));
    assert.equal(enoughAgain.hardButtonMisuseWarning, null);

    // 20 reviews: 4 Hard (20% < 25%), 1 Again (5%) -> null
    const lowHard = computeAnswerButtons(makeReviewBatch(4, 1, 15));
    assert.equal(lowHard.hardButtonMisuseWarning, null);
  });
});

describe('computeIntervalsAndMemoryState', () => {
  it('computes interval percentiles, memory averages, knowledge retained, and 4 histograms', () => {
    const now = new Date(localMs(2026, 5, 20, 12, 0));
    const preset: DeckPreset = { ...DEFAULT_PRESET, desiredRetention: 0.88 };
    const cards: Card[] = [
      makeCard({
        id: 'c1',
        noteId: 'n1',
        deckId: 'd1',
        state: 'Review',
        interval: 2,
        stability: 2,
        difficulty: 3,
        reps: 2,
        lastReviewedAt: now.getTime() - DAY_MS,
      }),
      makeCard({
        id: 'c2',
        noteId: 'n1',
        deckId: 'd1',
        state: 'Review',
        interval: 10,
        stability: 12,
        difficulty: 5,
        reps: 4,
        lastReviewedAt: now.getTime() - 2 * DAY_MS,
      }),
      makeCard({
        id: 'c3',
        noteId: 'n1',
        deckId: 'd1',
        state: 'Review',
        interval: 30,
        stability: 35,
        difficulty: 7,
        reps: 6,
        lastReviewedAt: now.getTime() - 5 * DAY_MS,
      }),
      // Ignored: reps === 0, suspended, deleted
      makeCard({ id: 'c4', noteId: 'n1', deckId: 'd1', state: 'New', queue: 'new', reps: 0 }),
      makeCard({ id: 'c5', noteId: 'n1', deckId: 'd1', state: 'Review', queue: 'suspended', reps: 5 }),
      makeCard({ id: 'c6', noteId: 'n1', deckId: 'd1', state: 'Review', reps: 5, deletedAt: 1 }),
    ];

    const mem = computeIntervalsAndMemoryState(cards, preset, now);
    assert.equal(mem.reviewedCount, 3);
    assert.equal(mem.medianDays, 10);
    assert.equal(mem.maxDays, 30);
    assert.equal(mem.avgDifficulty, 5);
    assert.ok(mem.avgRetrievabilityPct > 50 && mem.avgRetrievabilityPct <= 100);
    assert.ok(mem.estimatedKnowledgeRetained >= 2 && mem.estimatedKnowledgeRetained <= 3);
    assert.equal(
      mem.intervalHistogram.reduce((s, b) => s + b.count, 0),
      3
    );
    assert.equal(
      mem.stabilityHistogram.reduce((s, b) => s + b.count, 0),
      3
    );
    assert.equal(
      mem.difficultyHistogram.reduce((s, b) => s + b.count, 0),
      3
    );
    assert.equal(
      mem.retrievabilityHistogram.reduce((s, b) => s + b.count, 0),
      3
    );
  });
});

describe('computeHourlyPerformance', () => {
  it('identifies golden and fatigue hours when multiple hours meet >=5 review threshold', () => {
    const logs: RevlogEntry[] = [];
    // Hour 9: 6 reviews, all pass (100%)
    for (let i = 0; i < 6; i++) {
      logs.push(
        makeRevlog({
          id: `h9-${i}`,
          cardId: 'c1',
          reviewedAt: localMs(2026, 5, 20, 9, i),
          rating: 3,
          durationMs: 4000,
        })
      );
    }
    // Hour 23: 6 reviews, 3 fail (50%)
    for (let i = 0; i < 6; i++) {
      logs.push(
        makeRevlog({
          id: `h23-${i}`,
          cardId: 'c1',
          reviewedAt: localMs(2026, 5, 20, 23, i),
          rating: i < 3 ? 1 : 3,
          durationMs: 8000,
        })
      );
    }

    const res = computeHourlyPerformance(logs);
    assert.equal(res.series.length, 24);
    assert.equal(res.series[9].trueRetentionPct, 100);
    assert.equal(res.series[23].trueRetentionPct, 50);
    assert.equal(res.goldenHourLabel, '09:00 (100%)');
    assert.equal(res.fatigueHourLabel, '23:00 (50%)');
  });
});

describe('computeForgettingCurve', () => {
  it('buckets review-only entries by intervalBefore and omits empty buckets', () => {
    const nowMs = localMs(2026, 5, 20, 12, 0);
    const logs: RevlogEntry[] = [
      makeRevlog({ id: '1', cardId: 'c1', reviewedAt: nowMs, reviewType: 'review', intervalBefore: 1, rating: 3, retrievability: 0.92 }),
      makeRevlog({ id: '2', cardId: 'c2', reviewedAt: nowMs, reviewType: 'review', intervalBefore: 1, rating: 1, retrievability: 0.88 }),
      makeRevlog({ id: '3', cardId: 'c3', reviewedAt: nowMs, reviewType: 'review', intervalBefore: 10, rating: 3, retrievability: 0.90 }),
      makeRevlog({ id: '4', cardId: 'c4', reviewedAt: nowMs, reviewType: 'learn', intervalBefore: 1, rating: 1, retrievability: 0.5 }),
    ];

    const curve = computeForgettingCurve(logs);
    assert.equal(curve.length, 2);
    assert.equal(curve[0].bucket, '1h');
    assert.equal(curve[0].sampleSize, 2);
    assert.equal(curve[0].empiricalRecallPct, 50);
    assert.equal(curve[0].predictedRecallPct, 90);
    assert.equal(curve[1].bucket, '8–14h');
    assert.equal(curve[1].empiricalRecallPct, 100);
  });
});

describe('computeWeakPointRadar', () => {
  it('ranks topLeeches by lapses/difficulty, slowestCards with >=2 timed logs, and weakestDecks with >=3 reviews', () => {
    const decks: Deck[] = [
      makeDeck({ id: 'd1', name: 'WeakDeck' }),
      makeDeck({ id: 'd2', name: 'StrongDeck' }),
      makeDeck({ id: 'd3', name: 'SmallDeck' }),
    ];
    const notes: Note[] = [
      makeNote({ id: 'n1', fields: { Front: 'Leech A', Back: 'B' } }),
      makeNote({ id: 'n2', fields: { Text: 'Cloze Leech', Extra: '' } }),
      makeNote({ id: 'n3', fields: { Word: '遅いカード' } }),
    ];
    const cards: Card[] = [
      makeCard({ id: 'c1', noteId: 'n1', deckId: 'd1', lapses: 5, difficulty: 8 }),
      makeCard({ id: 'c2', noteId: 'n2', deckId: 'd1', lapses: 9, difficulty: 6 }),
      makeCard({ id: 'c3', noteId: 'n3', deckId: 'd2', lapses: 5, difficulty: 9.5 }),
      makeCard({ id: 'c-susp', noteId: 'n1', deckId: 'd1', queue: 'suspended', lapses: 20 }),
    ];

    const t = localMs(2026, 5, 20, 12, 0);
    const logs: RevlogEntry[] = [
      // Slowest card c3: 2 logs avg 20s
      makeRevlog({ id: 's1', cardId: 'c3', deckId: 'd2', reviewedAt: t, durationMs: 25_000, rating: 3 }),
      makeRevlog({ id: 's2', cardId: 'c3', deckId: 'd2', reviewedAt: t + 1, durationMs: 15_000, rating: 3 }),
      makeRevlog({ id: 's3', cardId: 'c3', deckId: 'd2', reviewedAt: t + 2, durationMs: 5_000, rating: 3 }),
      // Single-log card c2 (should NOT appear in slowestCards even with 50s)
      makeRevlog({ id: 's4', cardId: 'c2', deckId: 'd1', reviewedAt: t + 3, durationMs: 50_000, rating: 1 }),
      // WeakDeck d1: 1/3 passed (33.3%)
      makeRevlog({ id: 'w1', cardId: 'c1', deckId: 'd1', reviewedAt: t + 4, durationMs: 1000, rating: 1 }),
      makeRevlog({ id: 'w2', cardId: 'c1', deckId: 'd1', reviewedAt: t + 5, durationMs: 1000, rating: 3 }),
      // SmallDeck d3: only 2 reviews (excluded from weakestDecks)
      makeRevlog({ id: 'x1', cardId: 'c1', deckId: 'd3', reviewedAt: t + 6, durationMs: 1000, rating: 1 }),
      makeRevlog({ id: 'x2', cardId: 'c1', deckId: 'd3', reviewedAt: t + 7, durationMs: 1000, rating: 1 }),
    ];

    const radar = computeWeakPointRadar(cards, notes, decks, logs);
    assert.deepEqual(
      radar.topLeeches.map(l => ({ id: l.card.id, preview: l.preview })),
      [
        { id: 'c2', preview: 'Cloze Leech' },
        { id: 'c3', preview: '遅いカード' },
        { id: 'c1', preview: 'Leech A' },
      ]
    );
    assert.equal(radar.slowestCards.length, 2);
    assert.equal(radar.slowestCards[0].card.id, 'c3');
    assert.equal(radar.slowestCards[0].avgSeconds, 15);
    assert.equal(radar.slowestCards[0].count, 3);
    assert.equal(radar.slowestCards[1].card.id, 'c1');
    assert.equal(radar.slowestCards[1].avgSeconds, 1);

    assert.deepEqual(
      radar.weakestDecks.map(d => d.deckId),
      ['d1', 'd2']
    );
    assert.equal(radar.weakestDecks[0].retentionPct, 33.3);
    assert.equal(radar.weakestDecks[1].retentionPct, 100);
  });
});
