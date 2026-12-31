import {
  collection,
  db,
  doc,
  enableNetwork,
  getDoc,
  getDocs,
  isNetworkOrOfflineError,
  isQuotaError,
  query,
  setDoc,
  where,
  writeBatch,
} from '../lib/firebase';
import { ankiDb } from './database';
import { convertLegacyCloudCard, convertLegacyCloudDeck, convertLegacyHistoryItem } from './migrator';
import { enqueueSync } from './repository';
import type {
  Card,
  Deck,
  DeckPreset,
  Note,
  NoteType,
  RevlogEntry,
  SyncQueueItem,
} from '../types/anki';

const SYNC_BATCH_SIZE = 350;

/**
 * Strips `undefined` values so Firestore set()/merge() never throws.
 */
function stripUndefined<T extends Record<string, any>>(obj: T): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function getLastSyncedKey(uid: string): string {
  return `lastSyncedAt:${uid}`;
}

export async function getLastSyncedAt(uid: string): Promise<number | null> {
  const meta = await ankiDb.syncMeta.get(getLastSyncedKey(uid));
  return typeof meta?.value === 'number' && meta.value > 0 ? meta.value : null;
}

export async function getPendingSyncCount(): Promise<number> {
  return ankiDb.syncQueue.count();
}

/**
 * Enqueues local non-starter user records that may have been created while in Guest mode
 * before the user signed in, so Guest progress merges safely into their Google account.
 */
export async function enqueueLocalRecordsForAccountMerge(uid: string): Promise<number> {
  const mergedFlagKey = `guestMerged:${uid}`;
  const alreadyMerged = await ankiDb.syncMeta.get(mergedFlagKey);
  if (alreadyMerged?.value) return 0;

  let count = 0;
  await ankiDb.transaction(
    'rw',
    [ankiDb.decks, ankiDb.notes, ankiDb.cards, ankiDb.revlog, ankiDb.presets, ankiDb.syncQueue, ankiDb.syncMeta],
    async () => {
      const decks = await ankiDb.decks.toArray();
      const nonStarterDecks = decks.filter(d => d.id !== 'deck-getting-started' && !d.deletedAt);

      if (nonStarterDecks.length > 0) {
        for (const d of nonStarterDecks) {
          await enqueueSync('deck', d.id, 'upsert');
          count++;
        }
        const notes = await ankiDb.notes.toArray();
        for (const n of notes) {
          if (!n.id.startsWith('starter-')) {
            await enqueueSync('note', n.id, n.deletedAt ? 'delete' : 'upsert');
            count++;
          }
        }
        const cards = await ankiDb.cards.toArray();
        for (const c of cards) {
          if (!c.id.startsWith('starter-')) {
            await enqueueSync('card', c.id, c.deletedAt ? 'delete' : 'upsert');
            count++;
          }
        }
        const revlog = await ankiDb.revlog.toArray();
        for (const r of revlog) {
          if (!r.cardId.startsWith('starter-')) {
            await enqueueSync('revlog', r.id, 'upsert');
            count++;
          }
        }
        const presets = await ankiDb.presets.toArray();
        if (presets.some(p => p.updatedAt > 1)) {
          await enqueueSync('preset', 'preset-default', 'upsert');
          count++;
        }
      }
      await ankiDb.syncMeta.put({ key: mergedFlagKey, value: true });
    }
  );
  return count;
}

/**
 * Drains the local IndexedDB `syncQueue` outbox to Firestore using zero-permission-error
 * paths compatible with existing live Firestore security rules:
 * - `settings/{uid}` holds all presets & noteTypes in 1 compact doc
 * - `users/{uid}/decks/{deckId}` holds decks (`entityType: 'deck'`)
 * - `users/{uid}/cards/{cardId}` holds cards (`entityType: 'card'`)
 * - `users/{uid}/cards/note__{noteId}` holds notes (`entityType: 'note'`)
 * - `users/{uid}/history/{revlogId}` holds revlog (`entityType: 'revlog'`)
 */
export async function pushPendingQueue(uid: string): Promise<{ pushed: number }> {
  const queueItems = await ankiDb.syncQueue.orderBy('queuedAt').toArray();
  if (queueItems.length === 0) return { pushed: 0 };

  const settingsItems: SyncQueueItem[] = [];
  const docItems: SyncQueueItem[] = [];

  for (const item of queueItems) {
    if (item.entityType === 'preset' || item.entityType === 'noteType') {
      settingsItems.push(item);
    } else {
      docItems.push(item);
    }
  }

  let pushed = 0;

  // 1. Consolidate all preset & noteType changes into 1 Firestore doc write
  if (settingsItems.length > 0) {
    const [allPresets, allNoteTypes] = await Promise.all([
      ankiDb.presets.toArray(),
      ankiDb.noteTypes.toArray(),
    ]);
    await setDoc(
      doc(db, 'settings', uid),
      stripUndefined({
        schemaVersion: 2,
        userId: uid,
        presets: allPresets.map(p => stripUndefined(p)),
        noteTypes: allNoteTypes.map(nt => stripUndefined(nt)),
        updatedAt: Date.now(),
      }),
      { merge: true }
    );
    const ids = settingsItems.map(i => i.id).filter((x): x is number => x !== undefined);
    await ankiDb.syncQueue.bulkDelete(ids);
    pushed += ids.length;
  }

  // 2. Push deck/note/card/revlog in batched chunks of 350
  const chunks: SyncQueueItem[][] = [];
  for (let i = 0; i < docItems.length; i += SYNC_BATCH_SIZE) {
    chunks.push(docItems.slice(i, i + SYNC_BATCH_SIZE));
  }

  for (const chunk of chunks) {
    const batch = writeBatch(db);
    const processedIds: number[] = [];

    for (const item of chunk) {
      if (item.entityType === 'deck') {
        const record = await ankiDb.decks.get(item.entityId);
        const ref = doc(db, `users/${uid}/decks`, item.entityId);
        if (record) {
          batch.set(ref, stripUndefined({ ...record, entityType: 'deck', userId: uid }), { merge: true });
        } else if (item.op === 'delete') {
          batch.set(
            ref,
            { id: item.entityId, entityType: 'deck', userId: uid, deletedAt: Date.now(), updatedAt: Date.now() },
            { merge: true }
          );
        }
      } else if (item.entityType === 'card') {
        const record = await ankiDb.cards.get(item.entityId);
        const ref = doc(db, `users/${uid}/cards`, item.entityId);
        if (record) {
          batch.set(ref, stripUndefined({ ...record, entityType: 'card', userId: uid }), { merge: true });
        } else if (item.op === 'delete') {
          batch.set(
            ref,
            { id: item.entityId, entityType: 'card', userId: uid, deletedAt: Date.now(), updatedAt: Date.now() },
            { merge: true }
          );
        }
      } else if (item.entityType === 'note') {
        const record = await ankiDb.notes.get(item.entityId);
        const ref = doc(db, `users/${uid}/cards`, `note__${item.entityId}`);
        if (record) {
          batch.set(ref, stripUndefined({ ...record, entityType: 'note', userId: uid }), { merge: true });
        } else if (item.op === 'delete') {
          batch.set(
            ref,
            { id: item.entityId, entityType: 'note', userId: uid, deletedAt: Date.now(), updatedAt: Date.now() },
            { merge: true }
          );
        }
      } else if (item.entityType === 'revlog') {
        const record = await ankiDb.revlog.get(item.entityId);
        const ref = doc(db, `users/${uid}/history`, item.entityId);
        if (item.op === 'delete' || !record) {
          batch.delete(ref);
        } else {
          batch.set(ref, stripUndefined({ ...record, entityType: 'revlog', userId: uid }), { merge: true });
        }
      }

      if (item.id !== undefined) {
        processedIds.push(item.id);
      }
    }

    await batch.commit();
    await ankiDb.syncQueue.bulkDelete(processedIds);
    pushed += processedIds.length;
  }

  return { pushed };
}

/**
 * Incremental delta pull from Firestore. Uses `where('updatedAt', '>', lastSyncedAt)`
 * after the initial device sync to drastically minimize Firestore document reads.
 */
export async function pullRemoteDelta(uid: string): Promise<{ pulled: number }> {
  const lastSyncedAt = (await getLastSyncedAt(uid)) || 0;
  let pulled = 0;

  // 1. Settings (presets + noteTypes)
  const settingsSnap = await getDoc(doc(db, 'settings', uid));
  if (settingsSnap.exists()) {
    const data = settingsSnap.data() as any;
    const remotePresets: DeckPreset[] = Array.isArray(data.presets) ? data.presets : [];
    const remoteNoteTypes: NoteType[] = Array.isArray(data.noteTypes) ? data.noteTypes : [];

    await ankiDb.transaction('rw', [ankiDb.presets, ankiDb.noteTypes], async () => {
      for (const rp of remotePresets) {
        if (!rp?.id) continue;
        const local = await ankiDb.presets.get(rp.id);
        if (!local || (rp.updatedAt || 0) >= (local.updatedAt || 0)) {
          await ankiDb.presets.put(rp);
          pulled++;
        }
      }
      for (const rnt of remoteNoteTypes) {
        if (!rnt?.id) continue;
        const local = await ankiDb.noteTypes.get(rnt.id);
        if (!local || (rnt.updatedAt || 0) >= (local.updatedAt || 0)) {
          await ankiDb.noteTypes.put(rnt);
          pulled++;
        }
      }
    });
  }

  // Build query helper (delta when lastSyncedAt > 0, full scan once on fresh device)
  const buildColQuery = (path: string) => {
    const colRef = collection(db, path);
    return lastSyncedAt > 0 ? query(colRef, where('updatedAt', '>', lastSyncedAt)) : colRef;
  };

  // 2. Decks
  const decksSnap = await getDocs(buildColQuery(`users/${uid}/decks`));
  const deckTypeMap: Record<string, string> = {};
  const decksToPut: Deck[] = [];

  for (const d of decksSnap.docs) {
    const raw = { ...d.data(), id: d.id } as any;
    if (raw.deckType) deckTypeMap[d.id] = raw.deckType;
    const incoming: Deck =
      raw.entityType === 'deck' || typeof raw.presetId === 'string'
        ? {
            id: raw.id,
            name: raw.name || 'Untitled Deck',
            description: raw.description || '',
            presetId: raw.presetId || 'preset-default',
            isFiltered: raw.isFiltered,
            filterQuery: raw.filterQuery,
            collapsed: raw.collapsed,
            createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.parse(raw.createdAt || '') || Date.now(),
            updatedAt: raw.updatedAt || Date.now(),
            ...(raw.deletedAt ? { deletedAt: raw.deletedAt } : {}),
          }
        : convertLegacyCloudDeck(raw);

    const local = await ankiDb.decks.get(incoming.id);
    if (!local || incoming.updatedAt >= local.updatedAt) {
      decksToPut.push(incoming);
    }
  }
  if (decksToPut.length > 0) {
    await ankiDb.decks.bulkPut(decksToPut);
    pulled += decksToPut.length;
  }

  // 3. Notes & Cards (and legacy v1 cards)
  const cardsSnap = await getDocs(buildColQuery(`users/${uid}/cards`));
  const notesToPut: Note[] = [];
  const cardsToPut: Card[] = [];
  const cardDeckMap: Record<string, string> = {};

  for (const d of cardsSnap.docs) {
    const raw = { ...d.data() } as any;
    if (raw.entityType === 'note' || d.id.startsWith('note__')) {
      const noteId = raw.id || d.id.replace(/^note__/, '');
      const incomingNote: Note = {
        id: noteId,
        guid: raw.guid || noteId,
        noteTypeId: raw.noteTypeId || 'nt-basic',
        fields: raw.fields || {},
        tags: Array.isArray(raw.tags) ? raw.tags : [],
        mediaRefs: Array.isArray(raw.mediaRefs) ? raw.mediaRefs : [],
        occlusionMasks: raw.occlusionMasks,
        sourceMeta: raw.sourceMeta,
        createdAt: raw.createdAt || raw.updatedAt || Date.now(),
        updatedAt: raw.updatedAt || Date.now(),
        ...(raw.deletedAt ? { deletedAt: raw.deletedAt } : {}),
      };
      const local = await ankiDb.notes.get(incomingNote.id);
      if (!local || incomingNote.updatedAt >= local.updatedAt) {
        notesToPut.push(incomingNote);
      }
    } else if (raw.entityType === 'card' || typeof raw.noteId === 'string') {
      const cardId = raw.id || d.id;
      const incomingCard: Card = {
        id: cardId,
        noteId: raw.noteId,
        deckId: raw.deckId || 'deck-getting-started',
        templateOrd: typeof raw.templateOrd === 'number' ? raw.templateOrd : 0,
        state: raw.state || 'New',
        queue: raw.queue || 'new',
        flags: typeof raw.flags === 'number' ? raw.flags : 0,
        due: typeof raw.due === 'number' ? raw.due : Date.now(),
        interval: typeof raw.interval === 'number' ? raw.interval : 0,
        easeFactor: typeof raw.easeFactor === 'number' ? raw.easeFactor : 2.5,
        stability: typeof raw.stability === 'number' ? raw.stability : 0,
        difficulty: typeof raw.difficulty === 'number' ? raw.difficulty : 0,
        reps: typeof raw.reps === 'number' ? raw.reps : 0,
        lapses: typeof raw.lapses === 'number' ? raw.lapses : 0,
        stepIndex: typeof raw.stepIndex === 'number' ? raw.stepIndex : 0,
        lastReviewedAt: raw.lastReviewedAt,
        buriedUntil: raw.buriedUntil,
        isLeech: raw.isLeech,
        createdAt: raw.createdAt || raw.updatedAt || Date.now(),
        updatedAt: raw.updatedAt || Date.now(),
        ...(raw.deletedAt ? { deletedAt: raw.deletedAt } : {}),
      };
      cardDeckMap[incomingCard.id] = incomingCard.deckId;
      const local = await ankiDb.cards.get(incomingCard.id);
      if (!local || incomingCard.updatedAt >= local.updatedAt) {
        cardsToPut.push(incomingCard);
      }
    } else if (typeof raw.word === 'string') {
      // Legacy v1 card — convert on the fly without data loss
      const { note, card } = convertLegacyCloudCard({ ...raw, id: d.id }, deckTypeMap);
      cardDeckMap[card.id] = card.deckId;
      const localNote = await ankiDb.notes.get(note.id);
      const localCard = await ankiDb.cards.get(card.id);
      if (!localNote || note.updatedAt >= localNote.updatedAt) notesToPut.push(note);
      if (!localCard || card.updatedAt >= localCard.updatedAt) cardsToPut.push(card);
    }
  }

  if (notesToPut.length > 0 || cardsToPut.length > 0) {
    await ankiDb.transaction('rw', [ankiDb.notes, ankiDb.cards], async () => {
      if (notesToPut.length > 0) await ankiDb.notes.bulkPut(notesToPut);
      if (cardsToPut.length > 0) await ankiDb.cards.bulkPut(cardsToPut);
    });
    pulled += notesToPut.length + cardsToPut.length;
  }

  // 4. Revlog / history
  const histSnap = await getDocs(buildColQuery(`users/${uid}/history`));
  const revlogToPut: RevlogEntry[] = [];

  for (const d of histSnap.docs) {
    const raw = { ...d.data(), id: d.id } as any;
    const incoming: RevlogEntry =
      raw.entityType === 'revlog' || typeof raw.rating === 'number'
        ? {
            id: raw.id,
            cardId: raw.cardId,
            noteId: raw.noteId || `note-${raw.cardId}`,
            deckId: raw.deckId || cardDeckMap[raw.cardId] || '',
            reviewedAt: typeof raw.reviewedAt === 'number' ? raw.reviewedAt : Date.parse(raw.reviewedAt || '') || Date.now(),
            rating: raw.rating || 3,
            reviewType: raw.reviewType || 'review',
            durationMs: typeof raw.durationMs === 'number' ? Math.min(60000, raw.durationMs) : 0,
            intervalBefore: raw.intervalBefore || 0,
            intervalAfter: raw.intervalAfter || 0,
            stabilityBefore: raw.stabilityBefore || 0,
            stabilityAfter: raw.stabilityAfter || 0,
            difficultyBefore: raw.difficultyBefore || 0,
            difficultyAfter: raw.difficultyAfter || 0,
            retrievability: typeof raw.retrievability === 'number' ? raw.retrievability : 0.9,
            stateBefore: raw.stateBefore || 'New',
            stateAfter: raw.stateAfter || 'Review',
            updatedAt: raw.updatedAt || Date.now(),
          }
        : convertLegacyHistoryItem(raw, cardDeckMap);

    const local = await ankiDb.revlog.get(incoming.id);
    if (!local || incoming.updatedAt >= local.updatedAt) {
      revlogToPut.push(incoming);
    }
  }
  if (revlogToPut.length > 0) {
    await ankiDb.revlog.bulkPut(revlogToPut);
    pulled += revlogToPut.length;
  }

  return { pulled };
}

export async function runFullDeltaSync(
  uid: string,
  options?: { reconnect?: boolean }
): Promise<{ pushed: number; pulled: number; syncedAt: number }> {
  if (options?.reconnect) {
    await enableNetwork(db).catch(() => {});
  }
  await enqueueLocalRecordsForAccountMerge(uid);
  const { pushed } = await pushPendingQueue(uid);
  const { pulled } = await pullRemoteDelta(uid);
  const syncedAt = Date.now();
  await ankiDb.syncMeta.put({ key: getLastSyncedKey(uid), value: syncedAt });
  return { pushed, pulled, syncedAt };
}

export function classifySyncError(err: unknown): {
  status: 'quota_limited' | 'offline' | 'error';
  message: string;
} {
  if (isQuotaError(err)) {
    return {
      status: 'quota_limited',
      message: 'Batas kuota Firestore tercapai. Data lokal IndexedDB tetap aman dan sinkronisasi dijeda.',
    };
  }
  if (isNetworkOrOfflineError(err) || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    return {
      status: 'offline',
      message: 'Sedang offline. Perubahan disimpan lokal dan akan disinkronkan saat koneksi kembali.',
    };
  }
  const msg = err instanceof Error ? err.message : String(err || 'Kesalahan sinkronisasi tidak diketahui.');
  return {
    status: 'error',
    message: msg,
  };
}
