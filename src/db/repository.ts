import { ankiDb } from './database';
import { BUILTIN_NOTE_TYPES, DEFAULT_PRESET, createStarterCollection } from './defaults';
import type {
  Card,
  CardQueue,
  CardState,
  Deck,
  DeckPreset,
  Note,
  NoteSourceMeta,
  OcclusionMask,
  RevlogEntry,
  SyncEntityType,
} from '../types/anki';

function computeStudyDayKey(timestampMs: number, rolloverHour = 4): string {
  const shifted = new Date(timestampMs - rolloverHour * 3_600_000);
  const y = shifted.getFullYear();
  const m = String(shifted.getMonth() + 1).padStart(2, '0');
  const d = String(shifted.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function stateToActiveQueue(state: CardState): CardQueue {
  switch (state) {
    case 'Learning':
      return 'learning';
    case 'Review':
      return 'review';
    case 'Relearning':
      return 'relearning';
    default:
      return 'new';
  }
}

function genId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Coalesces sync queue writes inside the active Dexie transaction so rapid edits
 * to the same entity only push once.
 */
export async function enqueueSync(
  entityType: SyncEntityType,
  entityId: string,
  op: 'upsert' | 'delete'
): Promise<void> {
  const existing = await ankiDb.syncQueue
    .where('[entityType+entityId]')
    .equals([entityType, entityId])
    .first();

  if (existing && existing.id !== undefined) {
    await ankiDb.syncQueue.update(existing.id, {
      op,
      queuedAt: Date.now(),
      retryCount: 0,
      lastError: undefined,
    });
  } else {
    await ankiDb.syncQueue.add({
      entityType,
      entityId,
      op,
      queuedAt: Date.now(),
      retryCount: 0,
    });
  }
}

export function extractClozeIndices(text: string): number[] {
  const indices = new Set<number>();
  const regex = /\{\{c(\d+)::/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text || '')) !== null) {
    const n = parseInt(match[1], 10);
    if (!Number.isNaN(n) && n >= 1) {
      indices.add(n);
    }
  }
  if (indices.size === 0) return [1];
  return Array.from(indices).sort((a, b) => a - b);
}

export function extractOcclusionIndices(masks?: OcclusionMask[]): number[] {
  const indices = new Set<number>();
  (masks || []).forEach(m => {
    if (m.clozeIndex >= 1) indices.add(m.clozeIndex);
  });
  if (indices.size === 0) return [1];
  return Array.from(indices).sort((a, b) => a - b);
}

export async function ensureSeededDefaults(): Promise<void> {
  await ankiDb.transaction('rw', [ankiDb.noteTypes, ankiDb.presets], async () => {
    for (const nt of BUILTIN_NOTE_TYPES) {
      const existing = await ankiDb.noteTypes.get(nt.id);
      if (!existing) {
        await ankiDb.noteTypes.put(nt);
      }
    }
    const defaultPreset = await ankiDb.presets.get(DEFAULT_PRESET.id);
    if (!defaultPreset) {
      await ankiDb.presets.put(DEFAULT_PRESET);
    }
  });
}

export async function seedStarterIfEmpty(): Promise<boolean> {
  const deckCount = await ankiDb.decks.filter(d => !d.deletedAt).count();
  if (deckCount > 0) return false;

  const { deck, notes, cards } = createStarterCollection();
  await ankiDb.transaction('rw', [ankiDb.decks, ankiDb.notes, ankiDb.cards], async () => {
    await ankiDb.decks.put(deck);
    await ankiDb.notes.bulkPut(notes);
    await ankiDb.cards.bulkPut(cards);
  });
  return true;
}

export async function createDeck(input: {
  name: string;
  description?: string;
  presetId?: string;
}): Promise<Deck> {
  const now = Date.now();
  const deck: Deck = {
    id: genId('deck'),
    name: input.name.trim(),
    description: (input.description || '').trim(),
    presetId: input.presetId || DEFAULT_PRESET.id,
    createdAt: now,
    updatedAt: now,
  };
  await ankiDb.transaction('rw', [ankiDb.decks, ankiDb.syncQueue], async () => {
    await ankiDb.decks.put(deck);
    await enqueueSync('deck', deck.id, 'upsert');
  });
  return deck;
}

export async function updateDeck(
  id: string,
  patch: Partial<Pick<Deck, 'name' | 'description' | 'presetId' | 'collapsed'>>
): Promise<void> {
  await ankiDb.transaction('rw', [ankiDb.decks, ankiDb.syncQueue], async () => {
    const existing = await ankiDb.decks.get(id);
    if (!existing) return;
    const isCollapsedOnly =
      Object.keys(patch).length === 1 && Object.prototype.hasOwnProperty.call(patch, 'collapsed');
    const updated: Deck = {
      ...existing,
      ...patch,
      updatedAt: isCollapsedOnly ? existing.updatedAt : Date.now(),
    };
    await ankiDb.decks.put(updated);
    if (!isCollapsedOnly) {
      await enqueueSync('deck', id, 'upsert');
    }
  });
}

export async function softDeleteDeckCascade(deckId: string): Promise<void> {
  const now = Date.now();
  await ankiDb.transaction(
    'rw',
    [ankiDb.decks, ankiDb.cards, ankiDb.notes, ankiDb.syncQueue],
    async () => {
      const target = await ankiDb.decks.get(deckId);
      if (!target) return;

      const allDecks = await ankiDb.decks.toArray();
      const targetPrefix = `${target.name}::`;
      const decksToDelete = allDecks.filter(
        d => !d.deletedAt && (d.id === deckId || d.name.startsWith(targetPrefix))
      );
      const deckIds = new Set(decksToDelete.map(d => d.id));

      for (const d of decksToDelete) {
        await ankiDb.decks.put({ ...d, deletedAt: now, updatedAt: now });
        await enqueueSync('deck', d.id, 'delete');
      }

      const affectedCards = await ankiDb.cards
        .filter(c => !c.deletedAt && deckIds.has(c.deckId))
        .toArray();
      const affectedNoteIds = new Set<string>();

      for (const c of affectedCards) {
        affectedNoteIds.add(c.noteId);
        await ankiDb.cards.put({ ...c, deletedAt: now, updatedAt: now });
        await enqueueSync('card', c.id, 'delete');
      }

      for (const noteId of affectedNoteIds) {
        const remaining = await ankiDb.cards
          .where('noteId')
          .equals(noteId)
          .filter(c => !c.deletedAt)
          .count();
        if (remaining === 0) {
          const note = await ankiDb.notes.get(noteId);
          if (note && !note.deletedAt) {
            await ankiDb.notes.put({ ...note, deletedAt: now, updatedAt: now });
            await enqueueSync('note', noteId, 'delete');
          }
        }
      }
    }
  );
}

export async function savePreset(preset: DeckPreset): Promise<DeckPreset> {
  const updated: DeckPreset = { ...preset, updatedAt: Date.now() };
  await ankiDb.transaction('rw', [ankiDb.presets, ankiDb.syncQueue], async () => {
    await ankiDb.presets.put(updated);
    await enqueueSync('preset', updated.id, 'upsert');
  });
  return updated;
}

export async function softDeletePreset(presetId: string): Promise<void> {
  if (presetId === DEFAULT_PRESET.id) {
    throw new Error('Preset Default tidak dapat dihapus.');
  }
  const now = Date.now();
  await ankiDb.transaction('rw', [ankiDb.presets, ankiDb.decks, ankiDb.syncQueue], async () => {
    const preset = await ankiDb.presets.get(presetId);
    if (!preset) return;
    await ankiDb.presets.put({ ...preset, deletedAt: now, updatedAt: now });
    await enqueueSync('preset', presetId, 'delete');

    const affectedDecks = await ankiDb.decks.where('presetId').equals(presetId).toArray();
    for (const d of affectedDecks) {
      await ankiDb.decks.put({ ...d, presetId: DEFAULT_PRESET.id, updatedAt: now });
      await enqueueSync('deck', d.id, 'upsert');
    }
  });
}

function getTemplateOrdsForNote(
  noteTypeKind: string,
  fields: Record<string, string>,
  occlusionMasks?: OcclusionMask[]
): number[] {
  if (noteTypeKind === 'basic_reversed') return [0, 1];
  if (noteTypeKind === 'cloze') {
    return extractClozeIndices(fields.Text || '').map(i => i - 1);
  }
  if (noteTypeKind === 'image_occlusion') {
    return extractOcclusionIndices(occlusionMasks).map(i => i - 1);
  }
  return [0];
}

export async function createNoteWithCards(input: {
  deckId: string;
  noteTypeId: string;
  fields: Record<string, string>;
  tags?: string[];
  mediaRefs?: string[];
  occlusionMasks?: OcclusionMask[];
  sourceMeta?: NoteSourceMeta;
}): Promise<{ note: Note; cards: Card[] }> {
  const now = Date.now();
  const noteType = await ankiDb.noteTypes.get(input.noteTypeId);
  const kind = noteType?.kind || 'basic';

  const note: Note = {
    id: genId('note'),
    guid: genId('guid'),
    noteTypeId: input.noteTypeId,
    fields: input.fields,
    tags: (input.tags || []).map(t => t.trim()).filter(Boolean),
    mediaRefs: input.mediaRefs || [],
    occlusionMasks: input.occlusionMasks,
    sourceMeta: input.sourceMeta || { sourceType: 'manual' },
    createdAt: now,
    updatedAt: now,
  };

  const ords = getTemplateOrdsForNote(kind, input.fields, input.occlusionMasks);
  const cards: Card[] = ords.map(ord => ({
    id: genId('card'),
    noteId: note.id,
    deckId: input.deckId,
    templateOrd: ord,
    state: 'New',
    queue: 'new',
    flags: 0,
    due: now,
    interval: 0,
    easeFactor: 2.5,
    stability: 0,
    difficulty: 0,
    reps: 0,
    lapses: 0,
    stepIndex: 0,
    createdAt: now,
    updatedAt: now,
  }));

  await ankiDb.transaction('rw', [ankiDb.notes, ankiDb.cards, ankiDb.syncQueue], async () => {
    await ankiDb.notes.put(note);
    await enqueueSync('note', note.id, 'upsert');
    for (const c of cards) {
      await ankiDb.cards.put(c);
      await enqueueSync('card', c.id, 'upsert');
    }
  });

  return { note, cards };
}

export async function updateNoteAndSyncCards(
  noteId: string,
  patch: Partial<Pick<Note, 'fields' | 'tags' | 'mediaRefs' | 'occlusionMasks'>>
): Promise<void> {
  const now = Date.now();
  await ankiDb.transaction(
    'rw',
    [ankiDb.notes, ankiDb.cards, ankiDb.noteTypes, ankiDb.syncQueue],
    async () => {
      const existing = await ankiDb.notes.get(noteId);
      if (!existing) return;

      const updated: Note = {
        ...existing,
        ...patch,
        tags: patch.tags ? patch.tags.map(t => t.trim()).filter(Boolean) : existing.tags,
        updatedAt: now,
      };
      await ankiDb.notes.put(updated);
      await enqueueSync('note', noteId, 'upsert');

      const noteType = await ankiDb.noteTypes.get(updated.noteTypeId);
      const kind = noteType?.kind || 'basic';
      if (kind !== 'cloze' && kind !== 'image_occlusion') return;

      const desiredOrds = new Set(
        getTemplateOrdsForNote(kind, updated.fields, updated.occlusionMasks)
      );
      const existingCards = await ankiDb.cards.where('noteId').equals(noteId).toArray();
      const activeByOrd = new Map<number, Card>();
      const targetDeckId = existingCards[0]?.deckId;

      for (const c of existingCards) {
        if (!c.deletedAt) activeByOrd.set(c.templateOrd, c);
      }

      if (targetDeckId) {
        for (const ord of desiredOrds) {
          if (!activeByOrd.has(ord)) {
            const newCard: Card = {
              id: genId('card'),
              noteId,
              deckId: targetDeckId,
              templateOrd: ord,
              state: 'New',
              queue: 'new',
              flags: 0,
              due: now,
              interval: 0,
              easeFactor: 2.5,
              stability: 0,
              difficulty: 0,
              reps: 0,
              lapses: 0,
              stepIndex: 0,
              createdAt: now,
              updatedAt: now,
            };
            await ankiDb.cards.put(newCard);
            await enqueueSync('card', newCard.id, 'upsert');
          }
        }
      }

      for (const [ord, card] of activeByOrd.entries()) {
        if (!desiredOrds.has(ord)) {
          await ankiDb.cards.put({ ...card, deletedAt: now, updatedAt: now });
          await enqueueSync('card', card.id, 'delete');
        }
      }
    }
  );
}

export async function updateCard(cardId: string, patch: Partial<Card>): Promise<void> {
  await ankiDb.transaction('rw', [ankiDb.cards, ankiDb.syncQueue], async () => {
    const existing = await ankiDb.cards.get(cardId);
    if (!existing) return;
    const updated: Card = { ...existing, ...patch, updatedAt: Date.now() };
    await ankiDb.cards.put(updated);
    await enqueueSync('card', cardId, 'upsert');
  });
}

export async function softDeleteNoteCascade(noteId: string): Promise<void> {
  const now = Date.now();
  await ankiDb.transaction('rw', [ankiDb.notes, ankiDb.cards, ankiDb.syncQueue], async () => {
    const note = await ankiDb.notes.get(noteId);
    if (!note) return;
    await ankiDb.notes.put({ ...note, deletedAt: now, updatedAt: now });
    await enqueueSync('note', noteId, 'delete');

    const cards = await ankiDb.cards.where('noteId').equals(noteId).toArray();
    for (const c of cards) {
      if (!c.deletedAt) {
        await ankiDb.cards.put({ ...c, deletedAt: now, updatedAt: now });
        await enqueueSync('card', c.id, 'delete');
      }
    }
  });
}

/**
 * SRS-Safe Smart Priority Deduplication (per /ankiskillv1):
 * - Cards with reps > 0 ALWAYS beat cards with reps === 0.
 * - Losing duplicates are NEVER deleted: they are suspended and tagged `dup_suspended`.
 */
export async function suspendDuplicatesInDeck(
  deckId: string
): Promise<{ groupsFound: number; suspendedCount: number }> {
  const now = Date.now();
  let groupsFound = 0;
  let suspendedCount = 0;

  await ankiDb.transaction('rw', [ankiDb.cards, ankiDb.notes, ankiDb.syncQueue], async () => {
    const deckCards = await ankiDb.cards
      .where('deckId')
      .equals(deckId)
      .filter(c => !c.deletedAt && c.queue !== 'suspended')
      .toArray();

    const noteIds = Array.from(new Set(deckCards.map(c => c.noteId)));
    const notesMap = new Map<string, Note>();
    for (const nid of noteIds) {
      const n = await ankiDb.notes.get(nid);
      if (n && !n.deletedAt) notesMap.set(nid, n);
    }

    const byKey = new Map<string, Note[]>();
    for (const note of notesMap.values()) {
      const rawKey =
        note.fields.Front || note.fields.Word || note.fields.Pattern || note.fields.Text || '';
      const normalized = rawKey.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!normalized) continue;
      const readingKey = (note.fields.Reading || '').trim().toLowerCase();
      const key = `${note.noteTypeId}::${normalized}::${readingKey}`;
      const list = byKey.get(key) || [];
      list.push(note);
      byKey.set(key, list);
    }

    const cardsByNote = new Map<string, Card[]>();
    for (const c of deckCards) {
      const list = cardsByNote.get(c.noteId) || [];
      list.push(c);
      cardsByNote.set(c.noteId, list);
    }

    for (const group of byKey.values()) {
      if (group.length <= 1) continue;
      groupsFound += 1;

      // Sort winner first: higher total reps ALWAYS wins, then oldest createdAt
      group.sort((a, b) => {
        const repsA = (cardsByNote.get(a.id) || []).reduce((acc, c) => acc + (c.reps || 0), 0);
        const repsB = (cardsByNote.get(b.id) || []).reduce((acc, c) => acc + (c.reps || 0), 0);
        if (repsA > 0 && repsB === 0) return -1;
        if (repsB > 0 && repsA === 0) return 1;
        if (repsA !== repsB) return repsB - repsA;
        return a.createdAt - b.createdAt;
      });

      for (let i = 1; i < group.length; i++) {
        const loserNote = group[i];
        const nextTags = loserNote.tags.includes('dup_suspended')
          ? loserNote.tags
          : [...loserNote.tags, 'dup_suspended'];
        await ankiDb.notes.put({ ...loserNote, tags: nextTags, updatedAt: now });
        await enqueueSync('note', loserNote.id, 'upsert');

        for (const loserCard of cardsByNote.get(loserNote.id) || []) {
          await ankiDb.cards.put({ ...loserCard, queue: 'suspended', updatedAt: now });
          await enqueueSync('card', loserCard.id, 'upsert');
          suspendedCount += 1;
        }
      }
    }
  });

  return { groupsFound, suspendedCount };
}

export async function recordCardReview(updatedCard: Card, revlog: RevlogEntry): Promise<void> {
  await ankiDb.transaction(
    'rw',
    [ankiDb.cards, ankiDb.notes, ankiDb.revlog, ankiDb.syncQueue],
    async () => {
      await ankiDb.cards.put(updatedCard);
      await ankiDb.revlog.put(revlog);
      await enqueueSync('card', updatedCard.id, 'upsert');
      await enqueueSync('revlog', revlog.id, 'upsert');

      if (updatedCard.isLeech) {
        const note = await ankiDb.notes.get(updatedCard.noteId);
        if (note && !note.deletedAt && !note.tags.includes('leech')) {
          await ankiDb.notes.put({
            ...note,
            tags: [...note.tags, 'leech'],
            updatedAt: Date.now(),
          });
          await enqueueSync('note', note.id, 'upsert');
        }
      }
    }
  );
}

export async function unburyExpiredCards(rolloverHour = 4): Promise<number> {
  const todayKey = computeStudyDayKey(Date.now(), rolloverHour);
  let unburied = 0;
  const now = Date.now();
  await ankiDb.transaction('rw', [ankiDb.cards, ankiDb.syncQueue], async () => {
    const buried = await ankiDb.cards
      .filter(c => !c.deletedAt && (c.queue === 'userBuried' || c.queue === 'schedBuried'))
      .toArray();
    for (const c of buried) {
      if (!c.buriedUntil || c.buriedUntil < todayKey) {
        await ankiDb.cards.put({
          ...c,
          queue: stateToActiveQueue(c.state),
          buriedUntil: undefined,
          updatedAt: now,
        });
        await enqueueSync('card', c.id, 'upsert');
        unburied++;
      }
    }
  });
  return unburied;
}

export async function buryCard(
  cardId: string,
  rolloverHour = 4,
  type: 'userBuried' | 'schedBuried' = 'userBuried'
): Promise<void> {
  const todayKey = computeStudyDayKey(Date.now(), rolloverHour);
  await ankiDb.transaction('rw', [ankiDb.cards, ankiDb.syncQueue], async () => {
    const c = await ankiDb.cards.get(cardId);
    if (!c || c.deletedAt || c.queue === 'suspended') return;
    await ankiDb.cards.put({ ...c, queue: type, buriedUntil: todayKey, updatedAt: Date.now() });
    await enqueueSync('card', cardId, 'upsert');
  });
}

export async function buryNoteCards(
  noteId: string,
  rolloverHour = 4,
  excludeCardId?: string,
  type: 'userBuried' | 'schedBuried' = 'schedBuried'
): Promise<string[]> {
  const todayKey = computeStudyDayKey(Date.now(), rolloverHour);
  const buriedIds: string[] = [];
  const now = Date.now();
  await ankiDb.transaction('rw', [ankiDb.cards, ankiDb.syncQueue], async () => {
    const siblings = await ankiDb.cards.where('noteId').equals(noteId).toArray();
    for (const s of siblings) {
      if (s.deletedAt || s.id === excludeCardId || s.queue === 'suspended') continue;
      if (s.queue === 'userBuried' || s.queue === 'schedBuried') continue;
      await ankiDb.cards.put({ ...s, queue: type, buriedUntil: todayKey, updatedAt: now });
      await enqueueSync('card', s.id, 'upsert');
      buriedIds.push(s.id);
    }
  });
  return buriedIds;
}

export async function bulkUpdateCards(cardIds: string[], patch: Partial<Card>): Promise<void> {
  const now = Date.now();
  await ankiDb.transaction('rw', [ankiDb.cards, ankiDb.syncQueue], async () => {
    for (const id of cardIds) {
      const existing = await ankiDb.cards.get(id);
      if (!existing || existing.deletedAt) continue;
      await ankiDb.cards.put({ ...existing, ...patch, updatedAt: now });
      await enqueueSync('card', id, 'upsert');
    }
  });
}

export async function bulkToggleSuspendCards(cardIds: string[], suspend: boolean): Promise<void> {
  const now = Date.now();
  await ankiDb.transaction('rw', [ankiDb.cards, ankiDb.syncQueue], async () => {
    for (const id of cardIds) {
      const existing = await ankiDb.cards.get(id);
      if (!existing || existing.deletedAt) continue;
      const nextQueue = suspend ? 'suspended' : stateToActiveQueue(existing.state);
      await ankiDb.cards.put({ ...existing, queue: nextQueue, updatedAt: now });
      await enqueueSync('card', id, 'upsert');
    }
  });
}

export async function bulkResetCardsToNew(cardIds: string[]): Promise<void> {
  const now = Date.now();
  await ankiDb.transaction('rw', [ankiDb.cards, ankiDb.syncQueue], async () => {
    for (const id of cardIds) {
      const existing = await ankiDb.cards.get(id);
      if (!existing || existing.deletedAt) continue;
      await ankiDb.cards.put({
        ...existing,
        state: 'New',
        queue: 'new',
        due: now,
        interval: 0,
        easeFactor: 2.5,
        stability: 0,
        difficulty: 0,
        reps: 0,
        lapses: 0,
        stepIndex: 0,
        isLeech: false,
        buriedUntil: undefined,
        updatedAt: now,
      });
      await enqueueSync('card', id, 'upsert');
    }
  });
}

export async function bulkModifyNoteTags(
  noteIds: string[],
  opts: { add?: string[]; remove?: string[] }
): Promise<void> {
  const now = Date.now();
  const uniqueIds = Array.from(new Set(noteIds));
  const toAdd = (opts.add || []).map(t => t.trim()).filter(Boolean);
  const toRemove = new Set((opts.remove || []).map(t => t.trim().toLowerCase()).filter(Boolean));

  await ankiDb.transaction('rw', [ankiDb.notes, ankiDb.syncQueue], async () => {
    for (const nid of uniqueIds) {
      const note = await ankiDb.notes.get(nid);
      if (!note || note.deletedAt) continue;
      const next = note.tags.filter(t => !toRemove.has(t.toLowerCase()));
      for (const a of toAdd) {
        if (!next.some(t => t.toLowerCase() === a.toLowerCase())) {
          next.push(a);
        }
      }
      await ankiDb.notes.put({ ...note, tags: next, updatedAt: now });
      await enqueueSync('note', nid, 'upsert');
    }
  });
}

export async function bulkSoftDeleteNotes(noteIds: string[]): Promise<void> {
  const uniqueIds = Array.from(new Set(noteIds));
  for (const nid of uniqueIds) {
    await softDeleteNoteCascade(nid);
  }
}

export async function undoReview(previousCard: Card, revlogId: string): Promise<void> {
  const restored: Card = { ...previousCard, updatedAt: Date.now() };
  await ankiDb.transaction(
    'rw',
    [ankiDb.cards, ankiDb.revlog, ankiDb.syncQueue],
    async () => {
      await ankiDb.cards.put(restored);
      await ankiDb.revlog.delete(revlogId);
      await enqueueSync('card', restored.id, 'upsert');
      await enqueueSync('revlog', revlogId, 'delete');
    }
  );
}

export async function saveMediaBlob(file: Blob, filename: string): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const hash = Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  const existing = await ankiDb.mediaBlobs.get(hash);
  if (existing) return hash;

  await ankiDb.mediaBlobs.put({
    hash,
    filename,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
    blob: file,
    createdAt: Date.now(),
  });
  return hash;
}

export async function resetLocalDatabaseToStarter(): Promise<void> {
  await ankiDb.transaction(
    'rw',
    [
      ankiDb.decks,
      ankiDb.presets,
      ankiDb.noteTypes,
      ankiDb.notes,
      ankiDb.cards,
      ankiDb.revlog,
      ankiDb.mediaBlobs,
      ankiDb.syncQueue,
    ],
    async () => {
      await ankiDb.decks.clear();
      await ankiDb.presets.clear();
      await ankiDb.noteTypes.clear();
      await ankiDb.notes.clear();
      await ankiDb.cards.clear();
      await ankiDb.revlog.clear();
      await ankiDb.mediaBlobs.clear();
      await ankiDb.syncQueue.clear();
    }
  );
  await ensureSeededDefaults();
  await seedStarterIfEmpty();
}
