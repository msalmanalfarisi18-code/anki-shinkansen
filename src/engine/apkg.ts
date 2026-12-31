import JSZip from 'jszip';
import initSqlJs from 'sql.js';
import { ankiDb } from '../db/database';
import { DEFAULT_PRESET, UNIFIED_CARD_CSS } from '../db/defaults';
import { enqueueSync, saveMediaBlob } from '../db/repository';
import type {
  Card,
  CardFlag,
  CardQueue,
  CardState,
  Deck,
  MediaBlob,
  Note,
  NoteType,
  NoteTypeKind,
  RevlogEntry,
  RevlogRating,
  RevlogType,
} from '../types/anki';

const FIELD_SEP = '\x1f';

function loadSqlJs() {
  if (typeof window !== 'undefined') {
    return initSqlJs({
      locateFile: () => '/sql-wasm.wasm',
    });
  }
  return initSqlJs();
}

function stableNumericId(input: string, fallbackOffset = 0): number {
  let h1 = 0xdeadbeef ^ fallbackOffset;
  let h2 = 0x41c6ce57 ^ fallbackOffset;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const val = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return Math.max(1000000000000, Math.abs(val) % 8999999999999 + 1000000000000);
}

function simpleChecksum(text: string): number {
  const stripped = (text || '').replace(/<[^>]+>/g, '');
  let hash = 0;
  for (let i = 0; i < stripped.length; i++) {
    hash = (hash * 31 + stripped.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function buildAnkiCardRow(
  card: Card,
  crtSec: number,
  includeScheduling: boolean
): {
  type: number;
  queue: number;
  due: number;
  ivl: number;
  factor: number;
  reps: number;
  lapses: number;
  left: number;
  data: string;
} {
  if (!includeScheduling) {
    return {
      type: 0,
      queue: 0,
      due: 0,
      ivl: 0,
      factor: 2500,
      reps: 0,
      lapses: 0,
      left: 0,
      data: '{}',
    };
  }

  let type = 0;
  if (card.state === 'Learning') type = 1;
  else if (card.state === 'Review') type = 2;
  else if (card.state === 'Relearning') type = 3;

  let queue = type;
  if (card.queue === 'suspended') queue = -1;
  else if (card.queue === 'schedBuried') queue = -2;
  else if (card.queue === 'userBuried') queue = -3;

  let due = 0;
  let ivl = 0;
  if (type === 2) {
    due = Math.max(0, Math.round(card.due / 1000 - crtSec) / 86400);
    due = Math.round(due);
    ivl = Math.max(1, Math.round(card.interval || 1));
  } else if (type === 1 || type === 3) {
    due = Math.round(card.due / 1000);
    ivl = -Math.max(60, Math.round((card.interval || 0.0069) * 86400));
  } else {
    due = 0;
    ivl = 0;
  }

  const data =
    card.reps > 0 && card.stability > 0
      ? JSON.stringify({
          s: Number(card.stability.toFixed(4)),
          d: Number(card.difficulty.toFixed(4)),
        })
      : '{}';

  return {
    type,
    queue,
    due,
    ivl,
    factor: Math.round((card.easeFactor || 2.5) * 1000),
    reps: card.reps || 0,
    lapses: card.lapses || 0,
    left: type === 1 || type === 3 ? 1001 : 0,
    data,
  };
}

export async function exportToApkg(params: {
  decks: Deck[];
  notes: Note[];
  cards: Card[];
  noteTypes: NoteType[];
  revlog?: RevlogEntry[];
  mediaBlobs?: MediaBlob[];
  includeScheduling?: boolean;
}): Promise<Uint8Array> {
  const includeScheduling = params.includeScheduling ?? true;
  const SQL = await loadSqlJs();
  const db = new SQL.Database();

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const crtSec = nowSec;

  db.run(`
    CREATE TABLE col (
      id integer primary key,
      crt integer not null,
      mod integer not null,
      scm integer not null,
      ver integer not null,
      dty integer not null,
      usn integer not null,
      ls integer not null,
      conf text not null,
      models text not null,
      decks text not null,
      dconf text not null,
      tags text not null
    );
    CREATE TABLE notes (
      id integer primary key,
      guid text not null,
      mid integer not null,
      mod integer not null,
      usn integer not null,
      tags text not null,
      flds text not null,
      sfld text not null,
      csum integer not null,
      flags integer not null,
      data text not null
    );
    CREATE TABLE cards (
      id integer primary key,
      nid integer not null,
      did integer not null,
      ord integer not null,
      mod integer not null,
      usn integer not null,
      type integer not null,
      queue integer not null,
      due integer not null,
      ivl integer not null,
      factor integer not null,
      reps integer not null,
      lapses integer not null,
      left integer not null,
      odue integer not null,
      odid integer not null,
      flags integer not null,
      data text not null
    );
    CREATE TABLE revlog (
      id integer primary key,
      cid integer not null,
      usn integer not null,
      ease integer not null,
      ivl integer not null,
      lastIvl integer not null,
      factor integer not null,
      time integer not null,
      type integer not null
    );
    CREATE TABLE graves (
      usn integer not null,
      oid integer not null,
      type integer not null
    );
  `);

  const activeDecks = params.decks.filter(d => !d.deletedAt);
  const activeNotes = params.notes.filter(n => !n.deletedAt);
  const activeCards = params.cards.filter(c => !c.deletedAt);

  const deckIdMap = new Map<string, number>();
  const decksJson: Record<string, any> = {
    '1': {
      id: 1,
      mod: nowSec,
      name: 'Default',
      usn: -1,
      lrnToday: [0, 0],
      revToday: [0, 0],
      newToday: [0, 0],
      timeToday: [0, 0],
      collapsed: false,
      browserCollapsed: false,
      desc: '',
      dyn: 0,
      conf: 1,
      extendNew: 10,
      extendRev: 50,
    },
  };

  activeDecks.forEach((d, idx) => {
    const did = stableNumericId(d.id, idx + 1);
    deckIdMap.set(d.id, did);
    decksJson[String(did)] = {
      id: did,
      mod: Math.floor((d.updatedAt || nowMs) / 1000),
      name: d.name,
      usn: -1,
      lrnToday: [0, 0],
      revToday: [0, 0],
      newToday: [0, 0],
      timeToday: [0, 0],
      collapsed: Boolean(d.collapsed),
      browserCollapsed: false,
      desc: d.description || '',
      dyn: 0,
      conf: 1,
      extendNew: 10,
      extendRev: 50,
    };
  });

  const modelIdMap = new Map<string, number>();
  const modelsJson: Record<string, any> = {};
  const noteTypesMap = new Map(params.noteTypes.map(nt => [nt.id, nt]));

  params.noteTypes.forEach((nt, idx) => {
    const mid = stableNumericId(nt.id, idx + 100);
    modelIdMap.set(nt.id, mid);
    modelsJson[String(mid)] = {
      id: mid,
      name: nt.name,
      type: nt.kind === 'cloze' ? 1 : 0,
      mod: Math.floor((nt.updatedAt || nowMs) / 1000),
      usn: -1,
      sortf: 0,
      did: 1,
      tmpls: nt.templates.map(t => ({
        name: t.name,
        ord: t.ord,
        qfmt: t.qfmt,
        afmt: t.afmt,
        bqfmt: '',
        bafmt: '',
        did: null,
        bfont: '',
        bsize: 0,
      })),
      flds: nt.fields.map((fname, ord) => ({
        name: fname,
        ord,
        sticky: false,
        rtl: false,
        font: 'Arial',
        size: 18,
        media: [],
      })),
      css: nt.css || UNIFIED_CARD_CSS,
      latexPre: '\\documentclass[12pt]{article}\n\\special{papersize=3in,5in}\n\\pagestyle{empty}\n\\begin{document}\n',
      latexPost: '\\end{document}',
      latexsvg: false,
      req: [[0, 'any', [0]]],
    };
  });

  const dconfJson = {
    '1': {
      id: 1,
      mod: nowSec,
      name: 'Default',
      usn: -1,
      maxTaken: 60,
      autoplay: true,
      timer: 0,
      replayq: true,
      new: {
        bury: true,
        delays: [1, 10],
        initialFactor: 2500,
        ints: [1, 4, 7],
        order: 1,
        perDay: 20,
      },
      rev: {
        bury: false,
        ease4: 1.3,
        fuzz: 0.05,
        ivlFct: 1,
        maxIvl: 36500,
        perDay: 9999,
      },
      lapse: {
        delays: [10],
        leechAction: 1,
        leechFails: 8,
        minInt: 1,
        mult: 0,
      },
    },
  };

  db.run(
    'INSERT INTO col VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      1,
      crtSec,
      nowMs,
      nowMs,
      11,
      0,
      0,
      0,
      JSON.stringify({ nextPos: 1, estTimes: true, activeDecks: [1], sortType: 'noteFld', timeLim: 0, sortBackwards: false, addToCur: true, curDeck: 1, newBury: true, newSpread: 0, dueCounts: true, curModel: String(Array.from(modelIdMap.values())[0] || 1), collapseTime: 1200 }),
      JSON.stringify(modelsJson),
      JSON.stringify(decksJson),
      JSON.stringify(dconfJson),
      JSON.stringify({}),
    ]
  );

  const noteIdMap = new Map<string, number>();
  const insertNoteStmt = db.prepare(
    'INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  activeNotes.forEach((n, idx) => {
    const nid = stableNumericId(n.id, idx + 1000);
    noteIdMap.set(n.id, nid);
    const nt = noteTypesMap.get(n.noteTypeId);
    const mid = modelIdMap.get(n.noteTypeId) || Array.from(modelIdMap.values())[0] || 1;
    const fieldOrder = nt?.fields || Object.keys(n.fields || {});
    const fldsValues = fieldOrder.map(k => (n.fields?.[k] ?? '').toString());
    const fldsJoined = fldsValues.join(FIELD_SEP);
    const sfld = (fldsValues[0] || '').replace(/<[^>]+>/g, '');
    const tagsStr = n.tags && n.tags.length > 0 ? ` ${n.tags.join(' ')} ` : '';

    insertNoteStmt.run([
      nid,
      n.guid || n.id,
      mid,
      Math.floor((n.updatedAt || nowMs) / 1000),
      -1,
      tagsStr,
      fldsJoined,
      sfld,
      simpleChecksum(sfld),
      0,
      '',
    ]);
  });
  insertNoteStmt.free();

  const cardIdMap = new Map<string, number>();
  const insertCardStmt = db.prepare(
    'INSERT INTO cards VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  activeCards.forEach((c, idx) => {
    const nid = noteIdMap.get(c.noteId);
    const did = deckIdMap.get(c.deckId) || 1;
    if (!nid) return;
    const cid = stableNumericId(c.id, idx + 10000);
    cardIdMap.set(c.id, cid);
    const row = buildAnkiCardRow(c, crtSec, includeScheduling);

    insertCardStmt.run([
      cid,
      nid,
      did,
      c.templateOrd || 0,
      Math.floor((c.updatedAt || nowMs) / 1000),
      -1,
      row.type,
      row.queue,
      row.due,
      row.ivl,
      row.factor,
      row.reps,
      row.lapses,
      row.left,
      0,
      0,
      c.flags || 0,
      row.data,
    ]);
  });
  insertCardStmt.free();

  if (includeScheduling && params.revlog && params.revlog.length > 0) {
    const insertRevStmt = db.prepare('INSERT INTO revlog VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const seenRevIds = new Set<number>();
    for (const r of params.revlog) {
      const cid = cardIdMap.get(r.cardId);
      if (!cid) continue;
      let rid = Math.floor(r.reviewedAt);
      while (seenRevIds.has(rid)) rid++;
      seenRevIds.add(rid);

      let typeNum = 1;
      if (r.reviewType === 'learn') typeNum = 0;
      else if (r.reviewType === 'relearn') typeNum = 2;
      else if (r.reviewType === 'filtered') typeNum = 3;

      insertRevStmt.run([
        rid,
        cid,
        -1,
        r.rating,
        Math.round(r.intervalAfter || 0),
        Math.round(r.intervalBefore || 0),
        2500,
        Math.min(60000, Math.round(r.durationMs || 0)),
        typeNum,
      ]);
    }
    insertRevStmt.free();
  }

  const dbBytes = db.export();
  db.close();

  const zip = new JSZip();
  zip.file('collection.anki21', dbBytes);
  zip.file('collection.anki2', dbBytes);

  const mediaMap: Record<string, string> = {};
  if (params.mediaBlobs && params.mediaBlobs.length > 0) {
    for (let i = 0; i < params.mediaBlobs.length; i++) {
      const mb = params.mediaBlobs[i];
      mediaMap[String(i)] = mb.filename;
      const arr = await mb.blob.arrayBuffer();
      zip.file(String(i), arr);
    }
  }
  zip.file('media', JSON.stringify(mediaMap));

  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export function downloadApkgBlob(bytes: Uint8Array, filename: string): void {
  const safeName = filename.toLowerCase().endsWith('.apkg') ? filename : `${filename}.apkg`;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: 'application/apkg' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

export async function importFromApkg(
  input: ArrayBuffer | Uint8Array,
  options?: { includeScheduling?: boolean; deckPrefix?: string }
): Promise<{ decksCount: number; notesCount: number; cardsCount: number; mediaCount: number }> {
  const includeScheduling = options?.includeScheduling ?? true;
  const zip = await JSZip.loadAsync(input);

  const dbEntry = zip.file('collection.anki21') || zip.file('collection.anki2');
  if (!dbEntry) {
    if (zip.file('collection.anki21b')) {
      throw new Error(
        'File .apkg ini memakai format terkompresi zstd (collection.anki21b). Di Anki Desktop, ekspor ulang dengan mencentang "Support older Anki versions".'
      );
    }
    throw new Error('File .apkg tidak valid: tidak ditemukan collection.anki21 atau collection.anki2.');
  }

  // Extract & save media blobs (deduplicated via SHA-256)
  let mediaCount = 0;
  const mediaFile = zip.file('media');
  if (mediaFile) {
    try {
      const manifestText = await mediaFile.async('string');
      const manifest = JSON.parse(manifestText || '{}') as Record<string, string>;
      for (const [zipKey, filename] of Object.entries(manifest)) {
        const entry = zip.file(zipKey);
        if (!entry) continue;
        const data = await entry.async('uint8array');
        const blob = new Blob([data.slice()]);
        await saveMediaBlob(blob, filename);
        mediaCount++;
      }
    } catch {
      // Ignore malformed media manifests and continue importing cards
    }
  }

  const dbBytes = await dbEntry.async('uint8array');
  const SQL = await loadSqlJs();
  const db = new SQL.Database(dbBytes);
  const now = Date.now();

  try {
    const colRes = db.exec('SELECT crt, models, decks FROM col LIMIT 1');
    if (!colRes.length || !colRes[0].values.length) {
      throw new Error('Tabel col di dalam file .apkg kosong.');
    }
    const crtSec = Number(colRes[0].values[0][0]) || Math.floor(now / 1000);
    const modelsRaw = JSON.parse(String(colRes[0].values[0][1] || '{}')) as Record<string, any>;
    const decksRaw = JSON.parse(String(colRes[0].values[0][2] || '{}')) as Record<string, any>;

    const importedNoteTypes: NoteType[] = [];
    const midToNoteTypeId = new Map<string, string>();
    const midToFieldNames = new Map<string, string[]>();

    for (const [midKey, model] of Object.entries(modelsRaw)) {
      const fieldNames: string[] = Array.isArray(model.flds)
        ? model.flds.sort((a: any, b: any) => a.ord - b.ord).map((f: any) => String(f.name))
        : ['Front', 'Back'];
      midToFieldNames.set(midKey, fieldNames);

      const isCloze = model.type === 1;
      const tmplCount = Array.isArray(model.tmpls) ? model.tmpls.length : 1;

      if (isCloze && fieldNames.includes('Text')) {
        midToNoteTypeId.set(midKey, 'nt-cloze');
      } else if (!isCloze && fieldNames[0] === 'Front' && fieldNames[1] === 'Back' && tmplCount === 1) {
        midToNoteTypeId.set(midKey, 'nt-basic');
      } else if (!isCloze && fieldNames[0] === 'Front' && fieldNames[1] === 'Back' && tmplCount >= 2) {
        midToNoteTypeId.set(midKey, 'nt-basic-reversed');
      } else {
        const ntId = `nt-apkg-${midKey}`;
        midToNoteTypeId.set(midKey, ntId);
        const kind: NoteTypeKind = isCloze ? 'cloze' : tmplCount >= 2 ? 'basic_reversed' : 'basic';
        importedNoteTypes.push({
          id: ntId,
          name: String(model.name || `Imported ${midKey}`),
          kind,
          fields: fieldNames,
          templates: (model.tmpls || []).map((t: any, idx: number) => ({
            ord: typeof t.ord === 'number' ? t.ord : idx,
            name: String(t.name || `Card ${idx + 1}`),
            qfmt: String(t.qfmt || ''),
            afmt: String(t.afmt || ''),
          })),
          css: String(model.css || UNIFIED_CARD_CSS),
          updatedAt: now,
        });
      }
    }

    const didToDeckId = new Map<string, string>();
    const importedDecks: Deck[] = [];
    for (const [didKey, d] of Object.entries(decksRaw)) {
      const rawName = String(d.name || 'Imported Deck').replace(/\x1f/g, '::');
      if (didKey === '1' && rawName === 'Default') continue;
      const deckId = `deck-apkg-${didKey}-${now}`;
      didToDeckId.set(didKey, deckId);
      const prefixed = options?.deckPrefix ? `${options.deckPrefix}::${rawName}` : rawName;
      importedDecks.push({
        id: deckId,
        name: prefixed,
        description: String(d.desc || ''),
        presetId: DEFAULT_PRESET.id,
        createdAt: now,
        updatedAt: now,
      });
    }

    // Fallback deck if package only had Default
    const fallbackDeckId = importedDecks[0]?.id || `deck-apkg-${now}`;
    if (importedDecks.length === 0) {
      importedDecks.push({
        id: fallbackDeckId,
        name: options?.deckPrefix || 'Imported APKG',
        description: 'Diimpor dari file .apkg',
        presetId: DEFAULT_PRESET.id,
        createdAt: now,
        updatedAt: now,
      });
    }

    const nidToNoteId = new Map<string, string>();
    const importedNotes: Note[] = [];
    const notesRes = db.exec('SELECT id, guid, mid, tags, flds FROM notes');
    if (notesRes.length > 0) {
      for (const row of notesRes[0].values) {
        const nidStr = String(row[0]);
        const guid = String(row[1] || nidStr);
        const midStr = String(row[2]);
        const tagsStr = String(row[3] || '');
        const fldsStr = String(row[4] || '');

        const fieldNames = midToFieldNames.get(midStr) || ['Front', 'Back'];
        const parts = fldsStr.split(FIELD_SEP);
        const fields: Record<string, string> = {};
        fieldNames.forEach((fname, idx) => {
          fields[fname] = parts[idx] ?? '';
        });

        const noteId = `note-apkg-${nidStr}-${now}`;
        nidToNoteId.set(nidStr, noteId);
        importedNotes.push({
          id: noteId,
          guid,
          noteTypeId: midToNoteTypeId.get(midStr) || 'nt-basic',
          fields,
          tags: tagsStr.trim().split(/\s+/).filter(Boolean),
          mediaRefs: [],
          sourceMeta: { sourceType: 'apkg' },
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    const cidToCard = new Map<string, Card>();
    const importedCards: Card[] = [];
    const cardsRes = db.exec(
      'SELECT id, nid, did, ord, type, queue, due, ivl, factor, reps, lapses, flags, data FROM cards'
    );
    if (cardsRes.length > 0) {
      for (const row of cardsRes[0].values) {
        const cidStr = String(row[0]);
        const nidStr = String(row[1]);
        const didStr = String(row[2]);
        const ord = Number(row[3]) || 0;
        const typeNum = Number(row[4]) || 0;
        const queueNum = Number(row[5]) || 0;
        const dueNum = Number(row[6]) || 0;
        const ivlNum = Number(row[7]) || 0;
        const factorNum = Number(row[8]) || 2500;
        const repsNum = Number(row[9]) || 0;
        const lapsesNum = Number(row[10]) || 0;
        const flagsNum = Math.min(7, Math.max(0, Number(row[11]) || 0)) as CardFlag;
        const dataStr = String(row[12] || '{}');

        const noteId = nidToNoteId.get(nidStr);
        if (!noteId) continue;

        let state: CardState = 'New';
        let queue: CardQueue = 'new';
        let dueMs = now;
        let interval = 0;
        let stability = 0;
        let difficulty = 0;

        if (includeScheduling) {
          if (typeNum === 1) state = 'Learning';
          else if (typeNum === 2) state = 'Review';
          else if (typeNum === 3) state = 'Relearning';

          if (queueNum === -1) queue = 'suspended';
          else if (queueNum === -2) queue = 'schedBuried';
          else if (queueNum === -3) queue = 'userBuried';
          else if (state === 'Learning') queue = 'learning';
          else if (state === 'Review') queue = 'review';
          else if (state === 'Relearning') queue = 'relearning';

          if (typeNum === 2) {
            dueMs = (crtSec + dueNum * 86400) * 1000;
            interval = Math.max(1, ivlNum);
          } else if (typeNum === 1 || typeNum === 3) {
            dueMs = dueNum > 1_000_000_000 ? dueNum * 1000 : now;
            interval = ivlNum < 0 ? Math.abs(ivlNum) / 86400 : ivlNum;
          }

          try {
            const parsed = JSON.parse(dataStr || '{}');
            if (typeof parsed.s === 'number') stability = parsed.s;
            if (typeof parsed.d === 'number') difficulty = parsed.d;
          } catch {}
          if (repsNum > 0 && stability === 0) {
            stability = Math.max(1, interval || 1);
            difficulty = 5;
          }
        }

        const card: Card = {
          id: `card-apkg-${cidStr}-${now}`,
          noteId,
          deckId: didToDeckId.get(didStr) || fallbackDeckId,
          templateOrd: ord,
          state,
          queue,
          flags: flagsNum,
          due: dueMs,
          interval,
          easeFactor: Math.max(1.3, factorNum / 1000),
          stability,
          difficulty,
          reps: includeScheduling ? repsNum : 0,
          lapses: includeScheduling ? lapsesNum : 0,
          stepIndex: 0,
          createdAt: now,
          updatedAt: now,
        };
        cidToCard.set(cidStr, card);
        importedCards.push(card);
      }
    }

    const importedRevlog: RevlogEntry[] = [];
    if (includeScheduling) {
      const revRes = db.exec('SELECT id, cid, ease, ivl, lastIvl, time, type FROM revlog');
      if (revRes.length > 0) {
        for (const row of revRes[0].values) {
          const revTs = Number(row[0]) || now;
          const card = cidToCard.get(String(row[1]));
          if (!card) continue;
          const ease = Math.min(4, Math.max(1, Number(row[2]) || 3)) as RevlogRating;
          const typeNum = Number(row[6]) || 1;
          let reviewType: RevlogType = 'review';
          if (typeNum === 0) reviewType = 'learn';
          else if (typeNum === 2) reviewType = 'relearn';
          else if (typeNum === 3) reviewType = 'filtered';
          importedRevlog.push({
            id: `rev-apkg-${revTs}-${card.id}`,
            cardId: card.id,
            noteId: card.noteId,
            deckId: card.deckId,
            reviewedAt: revTs,
            rating: ease,
            reviewType,
            durationMs: Math.min(60000, Math.max(0, Number(row[5]) || 0)),
            intervalBefore: Math.max(0, Number(row[4]) || 0),
            intervalAfter: Math.max(0, Number(row[3]) || 0),
            stabilityBefore: 0,
            stabilityAfter: 0,
            difficultyBefore: 0,
            difficultyAfter: 0,
            retrievability: 0.9,
            stateBefore: reviewType === 'review' ? 'Review' : 'Learning',
            stateAfter: 'Review',
            updatedAt: now,
          });
        }
      }
    }

    await ankiDb.transaction(
      'rw',
      [ankiDb.noteTypes, ankiDb.decks, ankiDb.notes, ankiDb.cards, ankiDb.revlog, ankiDb.syncQueue],
      async () => {
        for (const nt of importedNoteTypes) {
          await ankiDb.noteTypes.put(nt);
          await enqueueSync('noteType', nt.id, 'upsert');
        }
        for (const d of importedDecks) {
          await ankiDb.decks.put(d);
          await enqueueSync('deck', d.id, 'upsert');
        }
        for (const n of importedNotes) {
          await ankiDb.notes.put(n);
          await enqueueSync('note', n.id, 'upsert');
        }
        for (const c of importedCards) {
          await ankiDb.cards.put(c);
          await enqueueSync('card', c.id, 'upsert');
        }
        if (importedRevlog.length > 0) {
          await ankiDb.revlog.bulkPut(importedRevlog);
          for (const r of importedRevlog) {
            await enqueueSync('revlog', r.id, 'upsert');
          }
        }
      }
    );

    return {
      decksCount: importedDecks.length,
      notesCount: importedNotes.length,
      cardsCount: importedCards.length,
      mediaCount,
    };
  } finally {
    db.close();
  }
}
