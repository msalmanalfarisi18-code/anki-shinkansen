import {
  createEmptyCard,
  default_w,
  fsrs,
  generatorParameters,
  Rating,
  State,
  type Card as FsrsCard,
  type Grade,
  type StepUnit,
} from 'ts-fsrs';
import type {
  Card,
  CardQueue,
  CardState,
  Deck,
  DeckCounts,
  DeckPreset,
  Note,
  NoteType,
  RevlogEntry,
  RevlogRating,
  RevlogType,
} from '../types/anki';
import { filterCardsByQuery } from './queryParser';

const MAX_REVIEW_DURATION_MS = 60_000;

/**
 * Computes Anki's logical study day key (`YYYY-MM-DD`) by subtracting the
 * rollover hour (default 4 AM local time).
 */
export function getStudyDayKey(timestampMs: number, rolloverHour = 4): string {
  const shifted = new Date(timestampMs - rolloverHour * 3_600_000);
  const y = shifted.getFullYear();
  const m = String(shifted.getMonth() + 1).padStart(2, '0');
  const d = String(shifted.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseStepsToStepUnits(stepsStr: string): StepUnit[] {
  if (!stepsStr || !stepsStr.trim()) return [];
  const tokens = stepsStr.trim().split(/\s+/);
  const result: StepUnit[] = [];
  for (const tok of tokens) {
    const match = tok.match(/^(\d+(?:\.\d+)?)(m|h|d)?$/i);
    if (!match) continue;
    const num = match[1];
    const unit = (match[2] || 'm').toLowerCase() as 'm' | 'h' | 'd';
    result.push(`${num}${unit}` as StepUnit);
  }
  return result;
}

function mapStateToFsrs(state: CardState): State {
  switch (state) {
    case 'Learning':
      return State.Learning;
    case 'Review':
      return State.Review;
    case 'Relearning':
      return State.Relearning;
    default:
      return State.New;
  }
}

function mapFsrsStateToCardState(state: State): { state: CardState; queue: CardQueue } {
  switch (state) {
    case State.Learning:
      return { state: 'Learning', queue: 'learning' };
    case State.Review:
      return { state: 'Review', queue: 'review' };
    case State.Relearning:
      return { state: 'Relearning', queue: 'relearning' };
    default:
      return { state: 'New', queue: 'new' };
  }
}

export function buildFsrsInstance(preset: DeckPreset) {
  const learning_steps = parseStepsToStepUnits(preset.learningSteps);
  const relearning_steps = parseStepsToStepUnits(preset.relearningSteps);
  const hasValidW =
    Array.isArray(preset.fsrsParameters) && preset.fsrsParameters.length === default_w.length;

  const params = generatorParameters({
    request_retention: Math.min(0.97, Math.max(0.7, preset.desiredRetention || 0.88)),
    enable_fuzz: preset.enableFuzz ?? true,
    enable_short_term: true,
    learning_steps: learning_steps.length > 0 ? learning_steps : ['1m', '10m'],
    relearning_steps: relearning_steps.length > 0 ? relearning_steps : ['10m'],
    ...(hasValidW ? { w: preset.fsrsParameters } : {}),
  });

  return fsrs(params);
}

export function toTsFsrsCard(card: Card): FsrsCard {
  if (card.state === 'New' && card.reps === 0) {
    return createEmptyCard(new Date(card.due || Date.now()));
  }
  const base = createEmptyCard(new Date(card.due || Date.now()));
  return {
    ...base,
    due: new Date(card.due || Date.now()),
    stability: Math.max(0.01, card.stability || card.interval || 1),
    difficulty: Math.min(10, Math.max(1, card.difficulty || 5)),
    scheduled_days: Math.max(0, Math.round(card.interval || 0)),
    learning_steps: card.stepIndex || 0,
    reps: card.reps || 0,
    lapses: card.lapses || 0,
    state: mapStateToFsrs(card.state),
    last_review: card.lastReviewedAt ? new Date(card.lastReviewedAt) : undefined,
  };
}

export function getCardRetrievability(card: Card, preset: DeckPreset, now = new Date()): number {
  if (card.state === 'New' || card.reps === 0 || card.stability <= 0) {
    return 1;
  }
  try {
    const f = buildFsrsInstance(preset);
    const val = f.get_retrievability(toTsFsrsCard(card), now, false);
    return Number.isFinite(val) ? val : 0.9;
  } catch {
    return 0.9;
  }
}

export function formatIntervalLabel(dueMs: number, nowMs: number): string {
  const diffMin = Math.max(1, Math.round((dueMs - nowMs) / 60_000));
  if (diffMin < 60) return `${diffMin}m`;
  const diffHours = diffMin / 60;
  if (diffHours < 24) return `${Math.round(diffHours)}j`;
  const diffDays = diffHours / 24;
  if (diffDays < 30) return `${Math.round(diffDays)}h`;
  const diffMonths = diffDays / 30.4375;
  if (diffMonths < 12) return `${diffMonths.toFixed(1)}bln`;
  return `${(diffDays / 365.25).toFixed(1)}thn`;
}

export function previewIntervals(
  card: Card,
  preset: DeckPreset,
  now = new Date()
): Record<RevlogRating, string> {
  const f = buildFsrsInstance(preset);
  const record = f.repeat(toTsFsrsCard(card), now);
  const nowMs = now.getTime();
  return {
    1: formatIntervalLabel(record[Rating.Again].card.due.getTime(), nowMs),
    2: formatIntervalLabel(record[Rating.Hard].card.due.getTime(), nowMs),
    3: formatIntervalLabel(record[Rating.Good].card.due.getTime(), nowMs),
    4: formatIntervalLabel(record[Rating.Easy].card.due.getTime(), nowMs),
  };
}

function getReviewType(stateBefore: CardState): RevlogType {
  if (stateBefore === 'Review') return 'review';
  if (stateBefore === 'Relearning') return 'relearn';
  return 'learn';
}

export function scheduleCardReview(
  card: Card,
  preset: DeckPreset,
  rating: RevlogRating,
  durationMs: number,
  now = new Date()
): { updatedCard: Card; revlog: RevlogEntry } {
  const nowMs = now.getTime();
  const cappedDuration = Math.max(0, Math.min(MAX_REVIEW_DURATION_MS, Math.round(durationMs)));
  const f = buildFsrsInstance(preset);
  const fsrsInput = toTsFsrsCard(card);
  const retrievabilityBefore = getCardRetrievability(card, preset, now);

  const grade = rating as Grade;
  const result = f.next(fsrsInput, now, grade);
  const nextFsrs = result.card;
  const mapped = mapFsrsStateToCardState(nextFsrs.state);

  const isLeech =
    nextFsrs.lapses >= (preset.leechThreshold || 8) &&
    rating === 1 &&
    (card.state === 'Review' || card.state === 'Relearning');

  const finalQueue: CardQueue =
    isLeech && preset.leechAction === 'suspend' ? 'suspended' : mapped.queue;

  const updatedCard: Card = {
    ...card,
    state: mapped.state,
    queue: finalQueue,
    due: nextFsrs.due.getTime(),
    interval:
      mapped.state === 'Review'
        ? Math.max(1, nextFsrs.scheduled_days)
        : Math.max(0, Number(((nextFsrs.due.getTime() - nowMs) / 86_400_000).toFixed(4))),
    stability: Number(nextFsrs.stability.toFixed(4)),
    difficulty: Number(nextFsrs.difficulty.toFixed(4)),
    reps: nextFsrs.reps,
    lapses: nextFsrs.lapses,
    stepIndex: nextFsrs.learning_steps,
    lastReviewedAt: nowMs,
    isLeech: card.isLeech || isLeech,
    updatedAt: nowMs,
  };

  const revlogId = `rev-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
  const revlog: RevlogEntry = {
    id: revlogId,
    cardId: card.id,
    noteId: card.noteId,
    deckId: card.deckId,
    reviewedAt: nowMs,
    rating,
    reviewType: getReviewType(card.state),
    durationMs: cappedDuration,
    intervalBefore: card.interval,
    intervalAfter: updatedCard.interval,
    stabilityBefore: card.stability,
    stabilityAfter: updatedCard.stability,
    difficultyBefore: card.difficulty,
    difficultyAfter: updatedCard.difficulty,
    retrievability: Number(retrievabilityBefore.toFixed(4)),
    stateBefore: card.state,
    stateAfter: updatedCard.state,
    updatedAt: nowMs,
  };

  return { updatedCard, revlog };
}

/**
 * Computes hierarchical deck counts (`Parent::Child` rolls up into `Parent`).
 */
export function getDeckCounts(
  decks: Deck[],
  cards: Card[],
  nowMs = Date.now()
): Record<string, DeckCounts> {
  const activeDecks = decks.filter(d => !d.deletedAt);
  const direct = new Map<string, DeckCounts>();
  for (const d of activeDecks) {
    direct.set(d.id, { newCount: 0, learnCount: 0, dueCount: 0, totalCount: 0, suspendedCount: 0 });
  }

  for (const c of cards) {
    if (c.deletedAt) continue;
    const stats = direct.get(c.deckId);
    if (!stats) continue;
    stats.totalCount += 1;
    if (c.queue === 'suspended') {
      stats.suspendedCount += 1;
      continue;
    }
    if (c.queue === 'userBuried' || c.queue === 'schedBuried') {
      continue;
    }
    if (c.state === 'New') {
      stats.newCount += 1;
    } else if (c.state === 'Learning' || c.state === 'Relearning') {
      stats.learnCount += 1;
    } else if (c.state === 'Review' && c.due <= nowMs) {
      stats.dueCount += 1;
    }
  }

  const rolledUp: Record<string, DeckCounts> = {};
  for (const d of activeDecks) {
    const prefix = `${d.name}::`;
    const sum: DeckCounts = { newCount: 0, learnCount: 0, dueCount: 0, totalCount: 0, suspendedCount: 0 };
    for (const candidate of activeDecks) {
      if (candidate.id === d.id || candidate.name.startsWith(prefix)) {
        const dc = direct.get(candidate.id);
        if (dc) {
          sum.newCount += dc.newCount;
          sum.learnCount += dc.learnCount;
          sum.dueCount += dc.dueCount;
          sum.totalCount += dc.totalCount;
          sum.suspendedCount += dc.suspendedCount;
        }
      }
    }
    rolledUp[d.id] = sum;
  }

  return rolledUp;
}

/**
 * Gathers due cards across target deck + all `Parent::Child` subdecks, sorted per preset rules
 * and enforcing daily New/Review quotas using today's revlog when provided.
 */
export function buildStudyQueue(
  decks: Deck[],
  cards: Card[],
  targetDeckId: string,
  preset: DeckPreset,
  now = new Date(),
  todayRevlog?: RevlogEntry[]
): Card[] {
  const nowMs = now.getTime();
  const learnAheadMs = (preset.learnAheadMinutes ?? 20) * 60_000;
  const targetDeck = decks.find(d => d.id === targetDeckId && !d.deletedAt);
  if (!targetDeck) return [];

  const prefix = `${targetDeck.name}::`;
  const matchingDeckIds = new Set(
    decks
      .filter(d => !d.deletedAt && (d.id === targetDeckId || d.name.startsWith(prefix)))
      .map(d => d.id)
  );

  const eligible = cards.filter(c => {
    if (c.deletedAt || !matchingDeckIds.has(c.deckId)) return false;
    if (c.queue === 'suspended' || c.queue === 'userBuried' || c.queue === 'schedBuried') return false;
    if (c.state === 'New') return true;
    if (c.state === 'Learning' || c.state === 'Relearning') return c.due <= nowMs + learnAheadMs;
    return c.due <= nowMs;
  });

  const learning = eligible
    .filter(c => c.state === 'Learning' || c.state === 'Relearning')
    .sort((a, b) => a.due - b.due);

  let newCards = eligible.filter(c => c.state === 'New');
  let reviews = eligible.filter(c => c.state === 'Review');

  if (!preset.disableDailyLimits) {
    let studiedNewToday = 0;
    let studiedReviewsToday = 0;
    if (todayRevlog && todayRevlog.length > 0) {
      const todayKey = getStudyDayKey(nowMs, preset.rolloverHour ?? 4);
      const seenNewIds = new Set<string>();
      for (const r of todayRevlog) {
        if (!matchingDeckIds.has(r.deckId)) continue;
        if (getStudyDayKey(r.reviewedAt, preset.rolloverHour ?? 4) !== todayKey) continue;
        if (r.stateBefore === 'New' && !seenNewIds.has(r.cardId)) {
          seenNewIds.add(r.cardId);
          studiedNewToday++;
        } else if (r.reviewType === 'review') {
          studiedReviewsToday++;
        }
      }
    }
    const remainingReviews = Math.max(0, preset.maxReviewsPerDay - studiedReviewsToday);
    const remainingNew = preset.newCardsIgnoreReviewLimit
      ? Math.max(0, preset.newCardsPerDay - studiedNewToday)
      : Math.max(0, Math.min(preset.newCardsPerDay - studiedNewToday, remainingReviews));

    reviews = reviews.slice(0, remainingReviews);
    newCards = newCards.slice(0, remainingNew);
  }

  // Sort reviews according to preset.reviewSortOrder (per /ankiskillv1: supports retrievabilityDescending)
  if (preset.reviewSortOrder === 'retrievabilityDescending') {
    const rMap = new Map(reviews.map(c => [c.id, getCardRetrievability(c, preset, now)]));
    reviews.sort((a, b) => (rMap.get(b.id) ?? 1) - (rMap.get(a.id) ?? 1));
  } else if (preset.reviewSortOrder === 'retrievabilityAscending') {
    const rMap = new Map(reviews.map(c => [c.id, getCardRetrievability(c, preset, now)]));
    reviews.sort((a, b) => (rMap.get(a.id) ?? 1) - (rMap.get(b.id) ?? 1));
  } else if (preset.reviewSortOrder === 'intervalAscending') {
    reviews.sort((a, b) => a.interval - b.interval);
  } else if (preset.reviewSortOrder === 'random') {
    reviews.sort(() => Math.random() - 0.5);
  } else {
    reviews.sort((a, b) => a.due - b.due);
  }

  if (preset.newReviewOrder === 'new_first') {
    return [...learning, ...newCards, ...reviews];
  }
  if (preset.newReviewOrder === 'reviews_first') {
    return [...learning, ...reviews, ...newCards];
  }
  // Mixed: interleave reviews and new cards cleanly after learning cards
  const mixed: Card[] = [];
  const maxLen = Math.max(reviews.length, newCards.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < reviews.length) mixed.push(reviews[i]);
    if (i < newCards.length) mixed.push(newCards[i]);
  }
  return [...learning, ...mixed];
}

export function buildFilteredStudyQueue(
  queryStr: string,
  ctx: {
    cards: Card[];
    notes: Note[];
    decks: Deck[];
    noteTypes: NoteType[];
    preset: DeckPreset;
    limit?: number;
    order?: 'due' | 'retrievabilityDescending' | 'lapsesDescending' | 'random';
    now?: Date;
  }
): Card[] {
  const now = ctx.now || new Date();
  const matched = filterCardsByQuery(queryStr, {
    cards: ctx.cards,
    notesMap: new Map(ctx.notes.map(n => [n.id, n])),
    decksMap: new Map(ctx.decks.map(d => [d.id, d])),
    noteTypesMap: new Map(ctx.noteTypes.map(nt => [nt.id, nt])),
    nowMs: now.getTime(),
  }).filter(c => c.queue !== 'suspended');

  const order = ctx.order || 'lapsesDescending';
  if (order === 'retrievabilityDescending') {
    const rMap = new Map(matched.map(c => [c.id, getCardRetrievability(c, ctx.preset, now)]));
    matched.sort((a, b) => (rMap.get(b.id) ?? 1) - (rMap.get(a.id) ?? 1));
  } else if (order === 'lapsesDescending') {
    matched.sort((a, b) => b.lapses - a.lapses || a.due - b.due);
  } else if (order === 'random') {
    matched.sort(() => Math.random() - 0.5);
  } else {
    matched.sort((a, b) => a.due - b.due);
  }

  return matched.slice(0, Math.max(1, ctx.limit ?? 50));
}
