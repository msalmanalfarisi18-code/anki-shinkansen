import type { Card, Deck, Note, NoteType } from '../types/anki';

export interface QueryContext {
  cards: Card[];
  notesMap: Map<string, Note>;
  decksMap: Map<string, Deck>;
  noteTypesMap: Map<string, NoteType>;
  nowMs?: number;
}

interface QueryToken {
  negated: boolean;
  key?: string;
  value: string;
}

/**
 * Tokenizes Anki-style search strings supporting double quotes, negation `-`,
 * and `key:value` predicates (e.g. `deck:"Biologi::Sel" -is:suspended prop:lapses>=3`).
 */
export function tokenizeQuery(input: string): QueryToken[] {
  const tokens: QueryToken[] = [];
  const src = (input || '').trim();
  let i = 0;

  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (i >= src.length) break;

    let negated = false;
    if (src[i] === '-') {
      negated = true;
      i++;
    }

    // Read until whitespace or colon (tracking quotes)
    let keyPart = '';
    while (i < src.length && !/\s/.test(src[i]) && src[i] !== ':' && src[i] !== '"') {
      keyPart += src[i++];
    }

    if (i < src.length && src[i] === ':') {
      i++; // consume ':'
      let val = '';
      if (i < src.length && src[i] === '"') {
        i++; // consume opening quote
        while (i < src.length && src[i] !== '"') {
          if (src[i] === '\\' && i + 1 < src.length) {
            i++;
          }
          val += src[i++];
        }
        if (i < src.length && src[i] === '"') i++; // consume closing quote
      } else {
        while (i < src.length && !/\s/.test(src[i])) {
          val += src[i++];
        }
      }
      tokens.push({
        negated,
        key: keyPart.toLowerCase(),
        value: val,
      });
    } else {
      let val = keyPart;
      if (i < src.length && src[i] === '"') {
        i++;
        while (i < src.length && src[i] !== '"') {
          if (src[i] === '\\' && i + 1 < src.length) i++;
          val += src[i++];
        }
        if (i < src.length && src[i] === '"') i++;
      }
      while (i < src.length && !/\s/.test(src[i])) {
        val += src[i++];
      }
      if (val) {
        tokens.push({ negated, value: val });
      }
    }
  }

  return tokens;
}

function compareProp(actual: number, op: string, target: number): boolean {
  switch (op) {
    case '>=':
      return actual >= target;
    case '<=':
      return actual <= target;
    case '>':
      return actual > target;
    case '<':
      return actual < target;
    case '=':
    case '==':
      return actual === target;
    default:
      return false;
  }
}

function matchesToken(
  token: QueryToken,
  card: Card,
  note: Note | undefined,
  deck: Deck | undefined,
  noteType: NoteType | undefined,
  nowMs: number
): boolean {
  const valLower = token.value.toLowerCase();

  if (!token.key) {
    const fieldsStr = note ? Object.values(note.fields || {}).join(' ').toLowerCase() : '';
    const tagsStr = note ? (note.tags || []).join(' ').toLowerCase() : '';
    const deckStr = (deck?.name || '').toLowerCase();
    return fieldsStr.includes(valLower) || tagsStr.includes(valLower) || deckStr.includes(valLower);
  }

  switch (token.key) {
    case 'deck': {
      if (!deck) return false;
      const dName = deck.name.toLowerCase();
      return dName === valLower || dName.startsWith(`${valLower}::`);
    }
    case 'tag': {
      if (!note) return false;
      return (note.tags || []).some(t => {
        const tl = t.toLowerCase();
        return tl === valLower || tl.startsWith(`${valLower}::`);
      });
    }
    case 'note': {
      if (!noteType) return false;
      return (
        noteType.name.toLowerCase().includes(valLower) ||
        noteType.kind.toLowerCase().includes(valLower)
      );
    }
    case 'is': {
      switch (valLower) {
        case 'new':
          return card.state === 'New' && card.queue !== 'suspended';
        case 'learn':
        case 'learning':
          return (
            (card.state === 'Learning' || card.state === 'Relearning') &&
            card.queue !== 'suspended'
          );
        case 'review':
          return card.state === 'Review' && card.queue !== 'suspended';
        case 'due':
          if (card.queue === 'suspended' || card.queue === 'userBuried' || card.queue === 'schedBuried') {
            return false;
          }
          return card.state === 'New' ? true : card.due <= nowMs;
        case 'suspended':
          return card.queue === 'suspended';
        case 'buried':
          return card.queue === 'userBuried' || card.queue === 'schedBuried';
        case 'leech':
          return Boolean(
            card.isLeech || (note?.tags || []).some(t => t.toLowerCase() === 'leech')
          );
        default:
          return false;
      }
    }
    case 'flag': {
      const flagNum = parseInt(token.value, 10);
      if (Number.isNaN(flagNum)) return false;
      return card.flags === flagNum;
    }
    case 'prop': {
      const match = token.value.match(/^([a-zA-Z]+)\s*(>=|<=|==|>|<|=)\s*(-?\d+(?:\.\d+)?)$/);
      if (!match) return false;
      const field = match[1].toLowerCase();
      const op = match[2];
      const num = parseFloat(match[3]);
      if (field === 'lapses') return compareProp(card.lapses, op, num);
      if (field === 'reps') return compareProp(card.reps, op, num);
      if (field === 'ivl' || field === 'interval') return compareProp(card.interval, op, num);
      if (field === 'd' || field === 'difficulty') return compareProp(card.difficulty, op, num);
      if (field === 's' || field === 'stability') return compareProp(card.stability, op, num);
      return false;
    }
    default: {
      // Treat unknown prefix as literal text search
      const full = `${token.key}:${token.value}`.toLowerCase();
      const fieldsStr = note ? Object.values(note.fields || {}).join(' ').toLowerCase() : '';
      return fieldsStr.includes(full);
    }
  }
}

export function filterCardsByQuery(queryStr: string, ctx: QueryContext): Card[] {
  const nowMs = ctx.nowMs ?? Date.now();
  const tokens = tokenizeQuery(queryStr);

  return ctx.cards.filter(card => {
    if (card.deletedAt) return false;
    const note = ctx.notesMap.get(card.noteId);
    if (!note || note.deletedAt) return false;
    if (tokens.length === 0) return true;

    const deck = ctx.decksMap.get(card.deckId);
    const noteType = ctx.noteTypesMap.get(note.noteTypeId);

    for (const token of tokens) {
      const matched = matchesToken(token, card, note, deck, noteType, nowMs);
      if (token.negated ? matched : !matched) {
        return false;
      }
    }
    return true;
  });
}
