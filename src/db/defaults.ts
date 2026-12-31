import { default_w } from 'ts-fsrs';
import type { Card, Deck, DeckPreset, Note, NoteType } from '../types/anki';

export const DEFAULT_FSRS_PARAMS: number[] = Array.from(default_w);

export const DEFAULT_PRESET: DeckPreset = {
  id: 'preset-default',
  name: 'Default',
  newCardsPerDay: 20,
  // Per /ankiskillv1: keep reviewsPerDay high so parent decks sort all subdecks fairly by retrievability
  maxReviewsPerDay: 9999,
  newCardsIgnoreReviewLimit: true,
  disableDailyLimits: false,
  learningSteps: '1m 10m',
  // Single short relearning step avoids redundant FSRS clicks
  relearningSteps: '10m',
  leechThreshold: 8,
  leechAction: 'tag',
  buryNewSiblings: true,
  buryReviewSiblings: false,
  rolloverHour: 4,
  learnAheadMinutes: 20,
  fsrsEnabled: true,
  // Sweet spot between 0.87–0.90 (~20-25% fewer reviews than 0.90)
  desiredRetention: 0.88,
  fsrsParameters: DEFAULT_FSRS_PARAMS,
  enableFuzz: true,
  newReviewOrder: 'mixed',
  reviewSortOrder: 'retrievabilityDescending',
  updatedAt: 1,
};

export const UNIFIED_CARD_CSS = `/* === ANKISKILL_CSS_START === */
:root {
  --kf-bg: #111113;
  --kf-text: #f4f4f5;
  --kf-muted: #525866;
  --kf-label: #6b7280;
  --kf-box-bg: rgba(96, 165, 250, 0.08);
  --kf-accent: #3b82f6;
  --font-size-body: 18px;
}
.nightMode {
  --kf-bg: #0c0c0e;
  --kf-text: #f4f4f5;
  --kf-muted: #b8c0cc;
  --kf-label: #9ca3af;
  --kf-box-bg: rgba(96, 165, 250, 0.12);
  --kf-accent: #60a5fa;
}
.card {
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans JP', sans-serif;
  font-size: var(--font-size-body);
  line-height: 1.55;
  text-align: center;
  color: var(--kf-text);
  background: var(--kf-bg);
  margin: 0;
  padding: 16px;
}
.kf-box {
  background: var(--kf-box-bg);
  border-left: 3px solid var(--kf-accent);
  border-radius: 8px;
  padding: 10px 14px;
  margin-top: 12px;
  text-align: left;
  font-size: 0.92em;
}
.kf-label {
  font-size: 0.72em;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--kf-label);
  margin-bottom: 4px;
}
.kf-jp ruby rt {
  visibility: visible !important;
  opacity: 0.9 !important;
  transform: none !important;
}
.cloze {
  font-weight: 700;
  color: #34d399;
}
@media (max-width: 640px) {
  :root {
    --font-size-body: 14px;
  }
}
/* === ANKISKILL_CSS_END === */`;

export const BUILTIN_NOTE_TYPES: NoteType[] = [
  {
    id: 'nt-basic',
    name: 'Basic',
    kind: 'basic',
    fields: ['Front', 'Back', 'Extra'],
    templates: [
      {
        ord: 0,
        name: 'Card 1',
        qfmt: '<div class="kf-front">{{Front}}</div>',
        afmt: '{{FrontSide}}<hr id="answer"><div class="kf-back">{{Back}}</div>{{#Extra}}<div class="kf-box">{{Extra}}</div>{{/Extra}}',
      },
    ],
    css: UNIFIED_CARD_CSS,
    updatedAt: 1,
  },
  {
    id: 'nt-basic-reversed',
    name: 'Basic (and Reversed)',
    kind: 'basic_reversed',
    fields: ['Front', 'Back', 'Extra'],
    templates: [
      {
        ord: 0,
        name: 'Forward',
        qfmt: '<div class="kf-front">{{Front}}</div>',
        afmt: '{{FrontSide}}<hr id="answer"><div class="kf-back">{{Back}}</div>{{#Extra}}<div class="kf-box">{{Extra}}</div>{{/Extra}}',
      },
      {
        ord: 1,
        name: 'Reverse',
        qfmt: '<div class="kf-front">{{Back}}</div>',
        afmt: '{{FrontSide}}<hr id="answer"><div class="kf-back">{{Front}}</div>{{#Extra}}<div class="kf-box">{{Extra}}</div>{{/Extra}}',
      },
    ],
    css: UNIFIED_CARD_CSS,
    updatedAt: 1,
  },
  {
    id: 'nt-cloze',
    name: 'Cloze',
    kind: 'cloze',
    fields: ['Text', 'Extra'],
    templates: [
      {
        ord: 0,
        name: 'Cloze',
        qfmt: '{{cloze:Text}}',
        afmt: '{{cloze:Text}}{{#Extra}}<div class="kf-box">{{Extra}}</div>{{/Extra}}',
      },
    ],
    css: UNIFIED_CARD_CSS,
    updatedAt: 1,
  },
  {
    id: 'nt-image-occlusion',
    name: 'Image Occlusion',
    kind: 'image_occlusion',
    fields: ['Header', 'Image', 'Extra'],
    templates: [
      {
        ord: 0,
        name: 'Occlusion',
        qfmt: '{{#Header}}<div class="kf-label">{{Header}}</div>{{/Header}}{{Image}}',
        afmt: '{{FrontSide}}<hr id="answer">{{#Extra}}<div class="kf-box">{{Extra}}</div>{{/Extra}}',
      },
    ],
    css: UNIFIED_CARD_CSS,
    updatedAt: 1,
  },
  {
    id: 'nt-japanese-vocab',
    name: 'Japanese Vocab',
    kind: 'japanese_vocab',
    fields: ['Word', 'Reading', 'MeaningId', 'MeaningEn', 'BreakdownId', 'BreakdownEn'],
    templates: [
      {
        ord: 0,
        name: 'Recognition',
        qfmt: '<div class="kf-jp">{{Word}}</div>',
        afmt: '<div class="kf-jp">{{Word}} ({{Reading}})</div><hr id="answer"><div>{{MeaningId}}</div><div style="color:var(--kf-muted)">{{MeaningEn}}</div>{{#BreakdownId}}<div class="kf-box">{{BreakdownId}}</div>{{/BreakdownId}}',
      },
    ],
    css: UNIFIED_CARD_CSS,
    updatedAt: 1,
  },
  {
    id: 'nt-japanese-bunpou',
    name: 'Japanese Bunpou',
    kind: 'japanese_bunpou',
    fields: ['Pattern', 'Reading', 'MeaningId', 'MeaningEn', 'ExplanationId', 'ExplanationEn'],
    templates: [
      {
        ord: 0,
        name: 'Bunpou',
        qfmt: '<div class="kf-jp">{{Pattern}}</div>',
        afmt: '<div class="kf-jp">{{Pattern}} ({{Reading}})</div><hr id="answer"><div>{{MeaningId}}</div><div style="color:var(--kf-muted)">{{MeaningEn}}</div>{{#ExplanationId}}<div class="kf-box">{{ExplanationId}}</div>{{/ExplanationId}}',
      },
    ],
    css: UNIFIED_CARD_CSS,
    updatedAt: 1,
  },
];

export function createStarterCollection(): { deck: Deck; notes: Note[]; cards: Card[] } {
  const now = Date.now();
  const deckId = 'deck-getting-started';

  const deck: Deck = {
    id: deckId,
    name: 'Mulai Belajar::Panduan Anki',
    description: 'Deck contoh untuk mencoba Basic, Basic (Reversed), Cloze, dan Japanese Vocab.',
    presetId: DEFAULT_PRESET.id,
    createdAt: now,
    updatedAt: now,
  };

  const makeCard = (id: string, noteId: string, templateOrd = 0): Card => ({
    id,
    noteId,
    deckId,
    templateOrd,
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
  });

  const notes: Note[] = [
    {
      id: 'starter-note-basic',
      guid: 'starter-guid-basic',
      noteTypeId: 'nt-basic',
      fields: {
        Front: 'Apa keunggulan utama algoritma **FSRS-5** dibanding SM-2?',
        Back: 'Memodelkan **Stability (S)**, **Difficulty (D)**, dan **Retrievability (R)** secara adaptif agar jumlah review lebih hemat untuk tingkat retensi yang sama.',
        Extra: 'Tips: Tekan `Space` untuk membuka jawaban, lalu `1`–`4` untuk menilai ingatan.',
      },
      tags: ['panduan', 'fsrs'],
      mediaRefs: [],
      sourceMeta: { sourceType: 'manual' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'starter-note-cloze',
      guid: 'starter-guid-cloze',
      noteTypeId: 'nt-cloze',
      fields: {
        Text: '{{c1::Mitokondria}} berfungsi menghasilkan energi dalam bentuk {{c2::ATP::singkatan 3 huruf}} di dalam sel.',
        Extra: 'Format Cloze otomatis membuat 1 kartu untuk setiap `{{c1::...}}`, `{{c2::...}}`.',
      },
      tags: ['panduan', 'cloze'],
      mediaRefs: [],
      sourceMeta: { sourceType: 'manual' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'starter-note-reversed',
      guid: 'starter-guid-reversed',
      noteTypeId: 'nt-basic-reversed',
      fields: {
        Front: 'Spaced Repetition',
        Back: 'Pengulangan Berjarak',
        Extra: 'Note tipe Basic (and Reversed) menghasilkan 2 kartu bolak-balik.',
      },
      tags: ['panduan'],
      mediaRefs: [],
      sourceMeta: { sourceType: 'manual' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'starter-note-jp',
      guid: 'starter-guid-jp',
      noteTypeId: 'nt-japanese-vocab',
      fields: {
        Word: '新幹線',
        Reading: 'しんかんせん',
        MeaningId: 'Kereta peluru Shinkansen',
        MeaningEn: 'Shinkansen bullet train',
        BreakdownId: '新 (baru) + 幹 (batang/utama) + 線 (jalur)',
        BreakdownEn: '新 (new) + 幹 (trunk/main) + 線 (line)',
      },
      tags: ['panduan', 'japanese'],
      mediaRefs: [],
      sourceMeta: { sourceType: 'manual' },
      createdAt: now,
      updatedAt: now,
    },
  ];

  const cards: Card[] = [
    makeCard('starter-card-basic-0', 'starter-note-basic', 0),
    makeCard('starter-card-cloze-1', 'starter-note-cloze', 0),
    makeCard('starter-card-cloze-2', 'starter-note-cloze', 1),
    makeCard('starter-card-rev-0', 'starter-note-reversed', 0),
    makeCard('starter-card-rev-1', 'starter-note-reversed', 1),
    makeCard('starter-card-jp-0', 'starter-note-jp', 0),
  ];

  return { deck, notes, cards };
}
