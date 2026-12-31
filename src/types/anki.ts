export type NoteTypeKind =
  | 'basic'
  | 'basic_reversed'
  | 'cloze'
  | 'image_occlusion'
  | 'japanese_vocab'
  | 'japanese_bunpou';

export interface CardTemplate {
  ord: number;
  name: string;
  qfmt: string;
  afmt: string;
}

export interface NoteType {
  id: string;
  name: string;
  kind: NoteTypeKind;
  fields: string[];
  templates: CardTemplate[];
  css: string;
  updatedAt: number;
  deletedAt?: number;
}

export interface OcclusionMask {
  id: string;
  label?: string;
  clozeIndex: number;
  x: number;      // normalized 0..1
  y: number;      // normalized 0..1
  width: number;  // normalized 0..1
  height: number; // normalized 0..1
}

export interface NoteSourceMeta {
  filename?: string;
  page?: number;
  sourceType: 'manual' | 'doc2anki' | 'apkg' | 'legacy';
}

export interface Note {
  id: string;
  guid: string;
  noteTypeId: string;
  fields: Record<string, string>;
  tags: string[];
  mediaRefs: string[];
  occlusionMasks?: OcclusionMask[];
  sourceMeta?: NoteSourceMeta;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export type CardState = 'New' | 'Learning' | 'Review' | 'Relearning';

export type CardQueue =
  | 'new'
  | 'learning'
  | 'review'
  | 'relearning'
  | 'suspended'
  | 'userBuried'
  | 'schedBuried';

export type CardFlag = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface Card {
  id: string;
  noteId: string;
  deckId: string;
  templateOrd: number;
  state: CardState;
  queue: CardQueue;
  flags: CardFlag;
  due: number;            // epoch ms
  interval: number;       // days (for Review) or fractional days/minutes indicator
  easeFactor: number;     // default 2.5
  stability: number;      // FSRS stability in days
  difficulty: number;     // FSRS difficulty 1..10
  reps: number;
  lapses: number;
  stepIndex: number;
  lastReviewedAt?: number;
  buriedUntil?: string;   // YYYY-MM-DD
  isLeech?: boolean;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface Deck {
  id: string;
  name: string;           // supports Parent::Child hierarchy
  description: string;
  presetId: string;
  isFiltered?: boolean;
  filterQuery?: string;
  collapsed?: boolean;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface DeckPreset {
  id: string;
  name: string;
  newCardsPerDay: number;
  maxReviewsPerDay: number;
  newCardsIgnoreReviewLimit: boolean;
  disableDailyLimits: boolean;
  learningSteps: string;
  relearningSteps: string;
  leechThreshold: number;
  leechAction: 'tag' | 'suspend';
  buryNewSiblings: boolean;
  buryReviewSiblings: boolean;
  rolloverHour: number;
  learnAheadMinutes: number;
  fsrsEnabled: boolean;
  desiredRetention: number;
  fsrsParameters: number[];
  enableFuzz: boolean;
  newReviewOrder: 'mixed' | 'new_first' | 'reviews_first';
  reviewSortOrder:
    | 'retrievabilityDescending'
    | 'retrievabilityAscending'
    | 'due'
    | 'intervalAscending'
    | 'random';
  updatedAt: number;
  deletedAt?: number;
}

export type RevlogRating = 1 | 2 | 3 | 4;
export type RevlogType = 'learn' | 'review' | 'relearn' | 'filtered';

export interface RevlogEntry {
  id: string;
  cardId: string;
  noteId: string;
  deckId: string;
  reviewedAt: number;     // epoch ms
  rating: RevlogRating;   // 1 Again, 2 Hard, 3 Good, 4 Easy
  reviewType: RevlogType;
  durationMs: number;     // capped at 60000 ms
  intervalBefore: number;
  intervalAfter: number;
  stabilityBefore: number;
  stabilityAfter: number;
  difficultyBefore: number;
  difficultyAfter: number;
  retrievability: number;
  stateBefore: CardState;
  stateAfter: CardState;
  updatedAt: number;
}

export interface MediaBlob {
  hash: string;           // SHA-256 hex
  filename: string;
  mimeType: string;
  size: number;
  blob: Blob;
  remoteUrl?: string;
  createdAt: number;
}

export type SyncEntityType = 'deck' | 'note' | 'card' | 'revlog' | 'preset' | 'noteType';

export interface SyncQueueItem {
  id?: number;
  entityType: SyncEntityType;
  entityId: string;
  op: 'upsert' | 'delete';
  queuedAt: number;
  retryCount: number;
  lastError?: string;
}

export interface SyncMeta {
  key: string;
  value: any;
}

export type SyncStatus =
  | 'idle'
  | 'syncing'
  | 'synced'
  | 'offline'
  | 'quota_limited'
  | 'error';

export interface SyncStateSummary {
  status: SyncStatus;
  pendingCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
  activeUid: string | null;
}

export interface DeckCounts {
  newCount: number;
  learnCount: number;
  dueCount: number;
  totalCount: number;
  suspendedCount: number;
}
