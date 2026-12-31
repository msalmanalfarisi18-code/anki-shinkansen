import type { Card, Deck, Note, OcclusionMask } from '../../types/anki';

export type DraftCardKind =
  | 'basic'
  | 'basic_reversed'
  | 'cloze'
  | 'image_occlusion'
  | 'japanese_vocab';

export interface DuplicateMatch {
  deckName: string;
  preview: string;
  score: number;
}

export interface DraftCard {
  id: string;
  sourceUnitId: string;
  sourceLabel: string;
  approved: boolean;
  kind: DraftCardKind;
  fields: Record<string, string>;
  tags: string[];
  occlusionMasks?: OcclusionMask[];
  imageDataUrl?: string;
  qualityWarning?: string;
  duplicateMatch?: DuplicateMatch;
}

export function getDraftPrimaryText(draft: DraftCard): string {
  const f = draft.fields || {};
  if (draft.kind === 'cloze') return f.Text || '';
  if (draft.kind === 'japanese_vocab') return f.Word || '';
  if (draft.kind === 'image_occlusion') return f.Header || draft.sourceLabel || '';
  return f.Front || '';
}

export function evaluateCardQuality(draft: DraftCard): string | undefined {
  const primary = getDraftPrimaryText(draft).trim();
  if (!primary) {
    return 'Field utama kosong';
  }
  if (draft.kind === 'cloze') {
    if (!/\{\{c\d+::[^}]+\}\}/.test(primary)) {
      return 'Belum ada penanda Cloze {{c1::...}}';
    }
    if (primary.length > 260) {
      return 'Terlalu panjang — pertimbangkan pecah atomik';
    }
    return undefined;
  }
  if (draft.kind === 'image_occlusion') {
    if (!draft.occlusionMasks || draft.occlusionMasks.length === 0) {
      return 'Belum ada kotak occlusion — gambar di canvas';
    }
    return undefined;
  }
  const back = (draft.fields.Back || draft.fields.MeaningId || '').trim();
  if (back.length > 240 || primary.length > 240) {
    return 'Terlalu panjang — pertimbangkan pecah atomik';
  }
  if (draft.kind === 'basic' || draft.kind === 'basic_reversed') {
    if (!back) return 'Jawaban (Back) kosong';
  }
  return undefined;
}

function normalizeForMatch(text: string): string {
  return (text || '')
    .replace(/\{\{c\d+::([^:}]+)(?:::[^}]+)?\}\}/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function jaccardSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = new Set(a.split(' ').filter(t => t.length > 1));
  const setB = new Set(b.split(' ').filter(t => t.length > 1));
  if (setA.size === 0 || setB.size === 0) {
    return a === b ? 1 : 0;
  }
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function findBestDuplicate(
  draft: DraftCard,
  existingNotes: Note[],
  existingCards: Card[],
  decksMap: Map<string, Deck>
): DuplicateMatch | undefined {
  if (draft.kind === 'image_occlusion') return undefined;
  const normDraft = normalizeForMatch(getDraftPrimaryText(draft));
  if (normDraft.length < 2) return undefined;

  const noteDeckMap = new Map<string, string>();
  for (const c of existingCards) {
    if (!c.deletedAt && !noteDeckMap.has(c.noteId)) {
      noteDeckMap.set(c.noteId, decksMap.get(c.deckId)?.name || 'Unknown Deck');
    }
  }

  let bestScore = 0;
  let bestMatch: DuplicateMatch | undefined;

  for (const note of existingNotes) {
    if (note.deletedAt) continue;
    const f = note.fields || {};
    const rawPreview = f.Front || f.Text || f.Word || f.Pattern || '';
    const normNote = normalizeForMatch(rawPreview);
    if (!normNote) continue;

    const score = jaccardSimilarity(normDraft, normNote);
    if (score >= 0.72 && score > bestScore) {
      bestScore = score;
      bestMatch = {
        deckName: noteDeckMap.get(note.id) || 'Unknown Deck',
        preview: rawPreview.slice(0, 70),
        score: Number(score.toFixed(2)),
      };
      if (score === 1) break;
    }
  }

  return bestMatch;
}
