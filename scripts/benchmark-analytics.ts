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
import { simulateFsrsWorkload } from '../src/engine/fsrsLab';
import { DEFAULT_PRESET } from '../src/db/defaults';
import type { Card, Deck, Note, RevlogEntry, RevlogRating, RevlogType } from '../src/types/anki';

const DAY_MS = 86_400_000;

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

function generateSyntheticDataset(nowMs: number) {
  const rand = mulberry32(20261231);
  const DECK_COUNT = 10;
  const CARD_COUNT = 5_000;
  const REVLOG_COUNT = 50_000;

  const decks: Deck[] = Array.from({ length: DECK_COUNT }, (_, i) => ({
    id: `deck-${i}`,
    name: i < 3 ? `Language::Level${i}` : `Subject::Topic${i}`,
    description: '',
    presetId: DEFAULT_PRESET.id,
    createdAt: nowMs - 365 * DAY_MS,
    updatedAt: nowMs,
  }));

  const notes: Note[] = Array.from({ length: CARD_COUNT }, (_, i) => ({
    id: `note-${i}`,
    guid: `guid-${i}`,
    noteTypeId: 'nt-basic',
    fields: { Front: `Prompt #${i}`, Back: `Answer #${i}` },
    tags: [`topic::t${i % 20}`],
    mediaRefs: [],
    createdAt: nowMs - 365 * DAY_MS,
    updatedAt: nowMs,
  }));

  const cards: Card[] = Array.from({ length: CARD_COUNT }, (_, i) => {
    const r = rand();
    const state = r < 0.12 ? 'New' : r < 0.2 ? 'Learning' : r < 0.25 ? 'Relearning' : 'Review';
    const queue =
      r > 0.98
        ? 'suspended'
        : state === 'New'
          ? 'new'
          : state === 'Learning'
            ? 'learning'
            : state === 'Relearning'
              ? 'relearning'
              : 'review';
    const interval = state === 'Review' ? Math.floor(1 + rand() * 240) : 0;
    const dueOffsetDays = Math.floor((rand() - 0.15) * 90);
    return {
      id: `card-${i}`,
      noteId: `note-${i}`,
      deckId: decks[i % DECK_COUNT].id,
      templateOrd: 0,
      state,
      queue,
      flags: 0,
      due: nowMs + dueOffsetDays * DAY_MS,
      interval,
      easeFactor: 2.5,
      stability: state === 'New' ? 0 : Math.max(0.5, interval * (0.8 + rand() * 0.4)),
      difficulty: state === 'New' ? 0 : 1 + rand() * 9,
      reps: state === 'New' ? 0 : 1 + Math.floor(rand() * 20),
      lapses: state === 'New' ? 0 : rand() < 0.15 ? 1 + Math.floor(rand() * 9) : 0,
      stepIndex: 0,
      lastReviewedAt: state === 'New' ? undefined : nowMs - Math.floor(rand() * 30) * DAY_MS,
      createdAt: nowMs - 365 * DAY_MS,
      updatedAt: nowMs,
    };
  });

  const revlog: RevlogEntry[] = Array.from({ length: REVLOG_COUNT }, (_, i) => {
    const cardIdx = i % CARD_COUNT;
    const c = cards[cardIdx];
    const ageMs = Math.floor(rand() * 365 * DAY_MS);
    const reviewedAt = nowMs - ageMs;
    const rtRoll = rand();
    const reviewType: RevlogType =
      rtRoll < 0.12 ? 'learn' : rtRoll < 0.2 ? 'relearn' : 'review';
    const ratRoll = rand();
    const rating: RevlogRating =
      ratRoll < 0.1 ? 1 : ratRoll < 0.25 ? 2 : ratRoll < 0.85 ? 3 : 4;
    const intervalBefore = reviewType === 'review' ? Math.max(1, Math.floor(rand() * 120)) : 0;

    return {
      id: `rev-${i}`,
      cardId: c.id,
      noteId: c.noteId,
      deckId: c.deckId,
      reviewedAt,
      rating,
      reviewType,
      durationMs: 1500 + Math.floor(rand() * 15_000),
      intervalBefore,
      intervalAfter: intervalBefore + 4,
      stabilityBefore: Math.max(0.5, intervalBefore),
      stabilityAfter: Math.max(1, intervalBefore + 4),
      difficultyBefore: 5,
      difficultyAfter: 5,
      retrievability: 0.78 + rand() * 0.2,
      stateBefore: reviewType === 'learn' ? 'New' : 'Review',
      stateAfter: 'Review',
      updatedAt: reviewedAt,
    };
  });

  return { decks, notes, cards, revlog };
}

function measure<T>(label: string, fn: () => T): { result: T; ms: number } {
  const t0 = performance.now();
  const result = fn();
  const ms = performance.now() - t0;
  console.log(`  ${label.padEnd(36)} ${ms.toFixed(2).padStart(8)} ms`);
  return { result, ms };
}

function main() {
  const nowMs = Date.now();
  const { decks, notes, cards, revlog } = generateSyntheticDataset(nowMs);
  const preset = DEFAULT_PRESET;

  console.log(
    `Benchmarking ${cards.length} cards, ${notes.length} notes, ${decks.length} decks, ${revlog.length} revlog entries...`
  );

  const totalStart = performance.now();

  const { result: scoped } = measure('filterAnalyticsScope', () =>
    filterAnalyticsScope({
      decks,
      cards,
      notes,
      revlog,
      deckId: 'all',
      tag: 'all',
      timeframeDays: 365,
      rolloverHour: preset.rolloverHour,
      nowMs,
    })
  );

  measure('1. computeTodayPulse', () =>
    computeTodayPulse(scoped.scopedCards, scoped.scopedRevlogAllTime, preset.rolloverHour, nowMs)
  );
  measure('2. computeTrueRetentionMatrix', () =>
    computeTrueRetentionMatrix(
      scoped.scopedRevlogAllTime,
      preset.desiredRetention,
      preset.rolloverHour,
      nowMs
    )
  );
  measure('3. computeFutureDueForecast (90d)', () =>
    computeFutureDueForecast(scoped.scopedCards, 90, preset.rolloverHour, nowMs)
  );
  measure('4. computeHeatmapAndStreak', () =>
    computeHeatmapAndStreak(scoped.scopedRevlogAllTime, preset.rolloverHour, nowMs)
  );
  measure('5. computeReviewHistorySeries', () =>
    computeReviewHistorySeries(scoped.scopedRevlogInWindow, 365, preset.rolloverHour)
  );
  measure('6. computeCardMaturity', () => computeCardMaturity(scoped.scopedCards));
  measure('7. computeAnswerButtons', () => computeAnswerButtons(scoped.scopedRevlogInWindow));
  measure('8. computeIntervalsAndMemoryState', () =>
    computeIntervalsAndMemoryState(scoped.scopedCards, preset, new Date(nowMs))
  );
  measure('9. computeHourlyPerformance', () =>
    computeHourlyPerformance(scoped.scopedRevlogInWindow)
  );
  measure('10. computeForgettingCurve', () =>
    computeForgettingCurve(scoped.scopedRevlogInWindow)
  );
  measure('11. computeWeakPointRadar', () =>
    computeWeakPointRadar(scoped.scopedCards, notes, scoped.scopedDecks, scoped.scopedRevlogInWindow)
  );
  measure('12. simulateFsrsWorkload (90d)', () =>
    simulateFsrsWorkload({
      cards: scoped.scopedCards,
      preset,
      newCardsPerDay: preset.newCardsPerDay,
      desiredRetention: preset.desiredRetention,
      horizonDays: 90,
    })
  );

  const totalMs = performance.now() - totalStart;
  console.log(`TOTAL ELAPSED: ${totalMs.toFixed(2)} ms (budget < 1000 ms)`);

  if (totalMs >= 1000) {
    console.error(`FAIL: Benchmark exceeded 1000 ms (${totalMs.toFixed(2)} ms)`);
    process.exit(1);
  }
  console.log('PASS: Benchmark completed under 1000 ms.');
}

main();
