import Dexie, { type Table } from 'dexie';
import type {
  Card,
  Deck,
  DeckPreset,
  MediaBlob,
  Note,
  NoteType,
  RevlogEntry,
  SyncMeta,
  SyncQueueItem,
} from '../types/anki';

export class AnkiShinkansenDB extends Dexie {
  decks!: Table<Deck, string>;
  presets!: Table<DeckPreset, string>;
  noteTypes!: Table<NoteType, string>;
  notes!: Table<Note, string>;
  cards!: Table<Card, string>;
  revlog!: Table<RevlogEntry, string>;
  mediaBlobs!: Table<MediaBlob, string>;
  syncQueue!: Table<SyncQueueItem, number>;
  syncMeta!: Table<SyncMeta, string>;

  constructor() {
    super('AnkiShinkansenV2');
    this.version(1).stores({
      decks: 'id, name, presetId, updatedAt, deletedAt',
      presets: 'id, name, updatedAt, deletedAt',
      noteTypes: 'id, name, kind, updatedAt',
      notes: 'id, guid, noteTypeId, *tags, updatedAt, deletedAt',
      cards: 'id, noteId, deckId, queue, state, due, flags, updatedAt, deletedAt, [deckId+queue], [deckId+due]',
      revlog: 'id, cardId, noteId, deckId, reviewedAt, reviewType, updatedAt',
      mediaBlobs: 'hash, filename, createdAt',
      syncQueue: '++id, [entityType+entityId], queuedAt',
      syncMeta: 'key',
    });
  }
}

export const ankiDb = new AnkiShinkansenDB();
