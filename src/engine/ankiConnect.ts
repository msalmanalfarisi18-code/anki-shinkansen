import type { Deck, Note, NoteType } from '../types/anki';

interface AnkiConnectResponse<T = any> {
  result: T;
  error: string | null;
}

async function callAnkiConnect<T = any>(
  action: string,
  params?: Record<string, any>
): Promise<T> {
  const payload: Record<string, any> = {
    action,
    version: 6,
  };
  // Per /ankiskillv1: only attach params when non-empty
  if (params && Object.keys(params).length > 0) {
    payload.params = params;
  }

  const res = await fetch('/api/ankiconnect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = (await res.json().catch(() => ({}))) as AnkiConnectResponse<T> & {
    error?: string;
  };
  if (!res.ok) {
    throw new Error(
      data?.error ||
        'Gagal menghubungi Anki Desktop via /api/ankiconnect. Pastikan Anki Desktop & AnkiConnect aktif.'
    );
  }
  if (data.error) {
    throw new Error(`AnkiConnect Error: ${data.error}`);
  }
  return data.result;
}

export async function checkAnkiConnectHealth(): Promise<{
  ok: boolean;
  version?: number;
  error?: string;
}> {
  try {
    const version = await callAnkiConnect<number>('version');
    return { ok: true, version };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function toAnkiConnectNotePayload(
  deckName: string,
  note: Note,
  noteType: NoteType | undefined
): Record<string, any> | null {
  const kind = noteType?.kind || 'basic';
  const f = note.fields || {};
  const tags = Array.from(new Set([...(note.tags || []), 'anki_shinkansen']));

  if (kind === 'cloze') {
    const text = (f.Text || '').trim();
    if (!text) return null;
    return {
      deckName,
      modelName: 'Cloze',
      fields: {
        Text: text,
        'Back Extra': f.Extra || '',
      },
      options: { allowDuplicate: false },
      tags,
    };
  }

  if (kind === 'japanese_vocab' || kind === 'japanese_bunpou') {
    const front = `${f.Word || f.Pattern || ''}`.trim();
    if (!front) return null;
    const backLines = [
      f.Reading ? `<b>${f.Reading}</b>` : '',
      f.MeaningId || '',
      f.MeaningEn ? `<div style="opacity:0.75">${f.MeaningEn}</div>` : '',
      f.BreakdownId || f.ExplanationId
        ? `<hr><div>${(f.BreakdownId || f.ExplanationId).replace(/\n/g, '<br>')}</div>`
        : '',
    ].filter(Boolean);
    return {
      deckName,
      modelName: 'Basic',
      fields: {
        Front: front,
        Back: backLines.join('<br>'),
      },
      options: { allowDuplicate: false },
      tags,
    };
  }

  const front = (f.Front || Object.values(f)[0] || '').trim();
  if (!front) return null;
  const backRaw = f.Back || Object.values(f)[1] || '';
  const back = f.Extra ? `${backRaw}<hr><div>${f.Extra}</div>` : backRaw;

  return {
    deckName,
    modelName: kind === 'basic_reversed' ? 'Basic (and reversed card)' : 'Basic',
    fields: { Front: front, Back: back },
    options: { allowDuplicate: false },
    tags,
  };
}

/**
 * Pushes all notes in a deck to Anki Desktop via AnkiConnect (chunks of 100),
 * then triggers AnkiWeb sync per /ankiskillv1 invariant #5.
 */
export async function pushDeckToAnkiDesktop(params: {
  deck: Deck;
  notes: Note[];
  noteTypes: NoteType[];
}): Promise<{ added: number; skippedDuplicates: number; synced: boolean }> {
  const health = await checkAnkiConnectHealth();
  if (!health.ok) {
    throw new Error(
      health.error ||
        'Anki Desktop tidak terdeteksi di 127.0.0.1:8765. Pastikan Anki Desktop terbuka dan add-on AnkiConnect (kode 2055492159) terpasang.'
    );
  }

  await callAnkiConnect('createDeck', { deck: params.deck.name });

  const ntMap = new Map(params.noteTypes.map(nt => [nt.id, nt]));
  const payloads = params.notes
    .filter(n => !n.deletedAt)
    .map(n => toAnkiConnectNotePayload(params.deck.name, n, ntMap.get(n.noteTypeId)))
    .filter((x): x is Record<string, any> => x !== null);

  let added = 0;
  let skippedDuplicates = 0;
  const CHUNK = 100;

  for (let i = 0; i < payloads.length; i += CHUNK) {
    const slice = payloads.slice(i, i + CHUNK);
    const results = await callAnkiConnect<Array<number | null>>('addNotes', { notes: slice });
    for (const id of results || []) {
      if (id !== null && id !== undefined) added++;
      else skippedDuplicates++;
    }
  }

  // Per /ankiskillv1: auto-sync to AnkiWeb at end of mutation
  let synced = false;
  try {
    await callAnkiConnect('sync');
    synced = true;
  } catch {
    synced = false;
  }

  return { added, skippedDuplicates, synced };
}
