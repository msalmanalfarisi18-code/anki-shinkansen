import { ankiDb } from './database';
import { DEFAULT_FSRS_PARAMS, DEFAULT_PRESET } from './defaults';
import { enqueueSync } from './repository';
import type {
  Card,
  CardQueue,
  CardState,
  Deck,
  DeckPreset,
  Note,
  RevlogEntry,
  RevlogRating,
  RevlogType,
} from '../types/anki';

export interface MigrationResult {
  migrated: boolean;
  decksCount: number;
  cardsCount: number;
  historyCount: number;
}

function mapLegacyState(state?: string): { state: CardState; queue: CardQueue } {
  switch (state) {
    case 'Learning':
      return { state: 'Learning', queue: 'learning' };
    case 'Relearning':
      return { state: 'Relearning', queue: 'relearning' };
    case 'Review':
      return { state: 'Review', queue: 'review' };
    default:
      return { state: 'New', queue: 'new' };
  }
}

function mapLegacyRating(rating?: string): RevlogRating {
  if (rating === 'Again') return 1;
  if (rating === 'Hard') return 2;
  if (rating === 'Easy') return 4;
  return 3;
}

function mapLegacyReviewType(stateBefore?: string): RevlogType {
  if (stateBefore === 'Review') return 'review';
  if (stateBefore === 'Relearning') return 'relearn';
  return 'learn';
}

export function convertLegacyCloudDeck(raw: any): Deck {
  const createdMs =
    typeof raw.createdAt === 'number'
      ? raw.createdAt
      : Date.parse(raw.createdAt || '') || Date.now();
  const groupPrefix = raw.group && !String(raw.name || '').includes('::') ? `${raw.group}::` : '';
  return {
    id: raw.id,
    name: `${groupPrefix}${raw.name || 'Untitled Deck'}`,
    description: raw.description || '',
    presetId: raw.presetId || DEFAULT_PRESET.id,
    createdAt: createdMs,
    updatedAt: raw.updatedAt || createdMs,
    ...(raw.deletedAt ? { deletedAt: raw.deletedAt } : {}),
  };
}

export function convertLegacyCloudCard(
  raw: any,
  deckTypeMap: Record<string, string> = {}
): { note: Note; card: Card } {
  const now = Date.now();
  const updatedAt = raw.updatedAt || now;
  const isBunpou = deckTypeMap[raw.deckId] === 'bunpou';
  const noteTypeId = isBunpou ? 'nt-japanese-bunpou' : 'nt-japanese-vocab';
  const noteId = `note-${raw.id}`;

  const note: Note = {
    id: noteId,
    guid: `legacy-${raw.id}`,
    noteTypeId,
    fields: isBunpou
      ? {
          Pattern: raw.word || '',
          Reading: raw.reading || '',
          MeaningId: raw.definitionId || '',
          MeaningEn: raw.definitionEn || '',
          ExplanationId: raw.breakdownId || '',
          ExplanationEn: raw.breakdownEn || '',
        }
      : {
          Word: raw.word || '',
          Reading: raw.reading || '',
          MeaningId: raw.definitionId || '',
          MeaningEn: raw.definitionEn || '',
          BreakdownId: raw.breakdownId || '',
          BreakdownEn: raw.breakdownEn || '',
        },
    tags: isBunpou ? ['legacy', 'bunpou'] : ['legacy', 'japanese'],
    mediaRefs: [],
    sourceMeta: { sourceType: 'legacy' },
    createdAt: updatedAt,
    updatedAt,
  };

  const { state, queue } = mapLegacyState(raw.state);
  const dueMs = Date.parse(raw.dueDate || '') || now;
  const lastRevMs = raw.lastReviewedAt ? Date.parse(raw.lastReviewedAt) || undefined : undefined;

  const card: Card = {
    id: raw.id,
    noteId,
    deckId: raw.deckId || 'philia-space',
    templateOrd: 0,
    state,
    queue,
    flags: 0,
    due: dueMs,
    interval: typeof raw.interval === 'number' ? raw.interval : 0,
    easeFactor: typeof raw.easeFactor === 'number' ? raw.easeFactor : 2.5,
    stability: typeof raw.stability === 'number' ? raw.stability : raw.reviewsCount > 0 ? 2.0 : 0,
    difficulty: typeof raw.difficulty === 'number' ? raw.difficulty : raw.reviewsCount > 0 ? 5.0 : 0,
    reps: typeof raw.reviewsCount === 'number' ? raw.reviewsCount : 0,
    lapses: typeof raw.lapses === 'number' ? raw.lapses : 0,
    stepIndex: typeof raw.learningStepIndex === 'number' ? raw.learningStepIndex : 0,
    lastReviewedAt: lastRevMs,
    createdAt: updatedAt,
    updatedAt,
  };

  return { note, card };
}

export function convertLegacyHistoryItem(raw: any, cardDeckMap: Record<string, string>): RevlogEntry {
  const reviewedAt =
    typeof raw.reviewedAt === 'number'
      ? raw.reviewedAt
      : Date.parse(raw.reviewedAt || '') || Date.now();
  const stateBefore = (raw.stateBefore || 'New') as CardState;
  const stateAfter = (raw.stateAfter || 'Review') as CardState;
  return {
    id: raw.id || `rev-${reviewedAt}-${raw.cardId}`,
    cardId: raw.cardId,
    noteId: `note-${raw.cardId}`,
    deckId: raw.deckId || cardDeckMap[raw.cardId] || 'philia-space',
    reviewedAt,
    rating: mapLegacyRating(raw.rating),
    reviewType: mapLegacyReviewType(raw.stateBefore),
    durationMs: 0,
    intervalBefore: typeof raw.intervalBefore === 'number' ? raw.intervalBefore : 0,
    intervalAfter: typeof raw.intervalAfter === 'number' ? raw.intervalAfter : 0,
    stabilityBefore: 0,
    stabilityAfter: 0,
    difficultyBefore: 0,
    difficultyAfter: 0,
    retrievability: 0.9,
    stateBefore,
    stateAfter,
    updatedAt: raw.updatedAt || reviewedAt,
  };
}

/**
 * One-time safe migration from legacy localStorage keys (`philia_*`) into IndexedDB v2.
 * Leaves legacy localStorage keys untouched as a read-only safety backup.
 */
export async function migrateLegacyLocalStorage(): Promise<MigrationResult> {
  if (typeof localStorage === 'undefined') {
    return { migrated: false, decksCount: 0, cardsCount: 0, historyCount: 0 };
  }

  const already = await ankiDb.syncMeta.get('legacyMigratedV2');
  if (already?.value) {
    return { migrated: false, decksCount: 0, cardsCount: 0, historyCount: 0 };
  }

  const rawDecksStr = localStorage.getItem('philia_decks');
  const rawCardsStr = localStorage.getItem('philia_cards');
  const rawSettingsStr = localStorage.getItem('philia_settings');
  const rawHistoryStr = localStorage.getItem('philia_history');

  let legacyDecks: any[] = [];
  let legacyCards: any[] = [];
  let legacyHistory: any[] = [];
  let legacySettings: any = null;

  try {
    if (rawDecksStr) legacyDecks = JSON.parse(rawDecksStr) || [];
    if (rawCardsStr) legacyCards = JSON.parse(rawCardsStr) || [];
    if (rawHistoryStr) legacyHistory = JSON.parse(rawHistoryStr) || [];
    if (rawSettingsStr) legacySettings = JSON.parse(rawSettingsStr) || null;
  } catch {
    // Corrupted JSON — mark migrated so we don't loop forever
    await ankiDb.syncMeta.put({ key: 'legacyMigratedV2', value: true });
    return { migrated: false, decksCount: 0, cardsCount: 0, historyCount: 0 };
  }

  if (legacyDecks.length === 0 && legacyCards.length === 0 && legacyHistory.length === 0) {
    await ankiDb.syncMeta.put({ key: 'legacyMigratedV2', value: true });
    return { migrated: false, decksCount: 0, cardsCount: 0, historyCount: 0 };
  }

  const deckTypeMap: Record<string, string> = {};
  legacyDecks.forEach(d => {
    if (d?.id) deckTypeMap[d.id] = d.deckType || 'vocabulary';
  });

  const cardDeckMap: Record<string, string> = {};
  legacyCards.forEach(c => {
    if (c?.id && c?.deckId) cardDeckMap[c.id] = c.deckId;
  });

  const migratedDecks = legacyDecks.filter(Boolean).map(convertLegacyCloudDeck);
  const migratedPairs = legacyCards
    .filter(Boolean)
    .map(raw => convertLegacyCloudCard(raw, deckTypeMap));
  const migratedHistory = legacyHistory
    .filter(Boolean)
    .map(raw => convertLegacyHistoryItem(raw, cardDeckMap));

  await ankiDb.transaction(
    'rw',
    [ankiDb.decks, ankiDb.notes, ankiDb.cards, ankiDb.revlog, ankiDb.presets, ankiDb.syncQueue, ankiDb.syncMeta],
    async () => {
      if (legacySettings) {
        const existingPreset = (await ankiDb.presets.get(DEFAULT_PRESET.id)) || DEFAULT_PRESET;
        const parsedFsrs =
          typeof legacySettings.fsrsParameters === 'string'
            ? legacySettings.fsrsParameters
                .split(',')
                .map((n: string) => parseFloat(n.trim()))
                .filter((n: number) => !Number.isNaN(n))
            : DEFAULT_FSRS_PARAMS;
        const updatedPreset: DeckPreset = {
          ...existingPreset,
          newCardsPerDay:
            typeof legacySettings.newCardsPerDay === 'number'
              ? legacySettings.newCardsPerDay
              : existingPreset.newCardsPerDay,
          maxReviewsPerDay:
            typeof legacySettings.maxReviewsPerDay === 'number'
              ? legacySettings.maxReviewsPerDay
              : existingPreset.maxReviewsPerDay,
          disableDailyLimits: Boolean(legacySettings.disableDailyLimits),
          learningSteps: legacySettings.learningSteps || existingPreset.learningSteps,
          relearningSteps: legacySettings.relearningSteps || existingPreset.relearningSteps,
          fsrsEnabled:
            typeof legacySettings.fsrsEnabled === 'boolean'
              ? legacySettings.fsrsEnabled
              : existingPreset.fsrsEnabled,
          desiredRetention:
            typeof legacySettings.desiredRetention === 'number'
              ? Math.min(0.97, Math.max(0.7, legacySettings.desiredRetention))
              : existingPreset.desiredRetention,
          fsrsParameters:
            parsedFsrs.length === DEFAULT_FSRS_PARAMS.length ? parsedFsrs : DEFAULT_FSRS_PARAMS,
          updatedAt: Date.now(),
        };
        await ankiDb.presets.put(updatedPreset);
        await enqueueSync('preset', updatedPreset.id, 'upsert');
      }

      for (const d of migratedDecks) {
        await ankiDb.decks.put(d);
        await enqueueSync('deck', d.id, 'upsert');
      }
      for (const { note, card } of migratedPairs) {
        await ankiDb.notes.put(note);
        await ankiDb.cards.put(card);
        await enqueueSync('note', note.id, 'upsert');
        await enqueueSync('card', card.id, 'upsert');
      }
      for (const h of migratedHistory) {
        await ankiDb.revlog.put(h);
        await enqueueSync('revlog', h.id, 'upsert');
      }

      await ankiDb.syncMeta.put({ key: 'legacyMigratedV2', value: true });
      await ankiDb.syncMeta.put({
        key: 'legacyMigrationSummary',
        value: {
          migratedAt: Date.now(),
          decksCount: migratedDecks.length,
          cardsCount: migratedPairs.length,
          historyCount: migratedHistory.length,
        },
      });
    }
  );

  return {
    migrated: true,
    decksCount: migratedDecks.length,
    cardsCount: migratedPairs.length,
    historyCount: migratedHistory.length,
  };
}
