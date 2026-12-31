import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Download,
  FileImage,
  FileText,
  Layers,
  Loader2,
  Plus,
  Scissors,
  Send,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { createDeck, createNoteWithCards, saveMediaBlob } from '../../db/repository';
import { pushDeckToAnkiDesktop } from '../../engine/ankiConnect';
import { downloadApkgBlob, exportToApkg } from '../../engine/apkg';
import type { Card, Deck, MediaBlob, Note, NoteType } from '../../types/anki';
import {
  base64ToBlob,
  dataUrlToBase64,
  parseFilesToSourceUnits,
  parseRangeExpression,
  type SourceUnit,
} from './fileParser';
import {
  evaluateCardQuality,
  findBestDuplicate,
  type DraftCard,
  type DraftCardKind,
} from './draftQa';
import OcclusionCanvasEditor from './OcclusionCanvasEditor';

interface Doc2AnkiStudioProps {
  decks: Deck[];
  notes: Note[];
  cards: Card[];
  noteTypes: NoteType[];
}

function kindToNoteTypeId(kind: DraftCardKind): string {
  switch (kind) {
    case 'basic_reversed':
      return 'nt-basic-reversed';
    case 'cloze':
      return 'nt-cloze';
    case 'image_occlusion':
      return 'nt-image-occlusion';
    case 'japanese_vocab':
      return 'nt-japanese-vocab';
    default:
      return 'nt-basic';
  }
}

export default function Doc2AnkiStudio({
  decks,
  notes,
  cards,
  noteTypes,
}: Doc2AnkiStudioProps) {
  const activeDecks = useMemo(() => decks.filter(d => !d.deletedAt), [decks]);
  const decksMap = useMemo(() => new Map(activeDecks.map(d => [d.id, d])), [activeDecks]);

  const [modeTab, setModeTab] = useState<'studio' | 'batch'>('studio');
  const [sourceUnits, setSourceUnits] = useState<SourceUnit[]>([]);
  const [rangeInput, setRangeInput] = useState('');
  const [parseMessage, setParseMessage] = useState<string | null>(null);
  const [isParsing, setIsParsing] = useState(false);

  // Generation options
  const [style, setStyle] = useState<'auto' | 'basic' | 'basic_reversed' | 'cloze' | 'image_occlusion' | 'japanese_vocab'>('auto');
  const [density, setDensity] = useState<'high_yield' | 'balanced' | 'exhaustive'>('balanced');
  const [language, setLanguage] = useState<'same' | 'id' | 'en' | 'bilingual'>('id');
  const [customInstruction, setCustomInstruction] = useState('');

  // Generation progress
  const [isGenerating, setIsGenerating] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number; label: string } | null>(null);
  const [genErrors, setGenErrors] = useState<string[]>([]);

  // Workbench state
  const [drafts, setDrafts] = useState<DraftCard[]>([]);
  const [focusedDraftId, setFocusedDraftId] = useState<string | null>(null);
  const [splittingDraftId, setSplittingDraftId] = useState<string | null>(null);
  const [detectingOccDraftId, setDetectingOccDraftId] = useState<string | null>(null);

  // Publish state
  const [targetDeckId, setTargetDeckId] = useState(activeDecks[0]?.id || '');
  const [newDeckName, setNewDeckName] = useState('');
  const [batchTags, setBatchTags] = useState('doc2anki');
  const [isPublishing, setIsPublishing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Quick Batch Text Importer
  const [batchMode, setBatchMode] = useState<'basic' | 'cloze'>('basic');
  const [batchText, setBatchText] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  const showToast = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4000);
  };

  const ingestFiles = async (files: File[]) => {
    if (files.length === 0) return;
    try {
      setIsParsing(true);
      const parsed = await parseFilesToSourceUnits(files, setParseMessage);
      setSourceUnits(prev => [...prev, ...parsed]);
      const firstFile = files[0].name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase();
      setBatchTags(prev => (prev === 'doc2anki' && firstFile ? `doc2anki source::${firstFile}` : prev));
      showToast(`${parsed.length} halaman/bagian siap diproses.`);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal membaca file.');
    } finally {
      setIsParsing(false);
      setParseMessage(null);
    }
  };

  // Clipboard Ctrl+V paste support for screenshots
  useEffect(() => {
    if (modeTab !== 'studio') return;
    const onPaste = (e: ClipboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const items = Array.from(e.clipboardData?.items || []);
      const imgFiles: File[] = [];
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length > 0) {
        e.preventDefault();
        ingestFiles(imgFiles);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [modeTab]);

  const enrichDraft = (raw: DraftCard): DraftCard => ({
    ...raw,
    qualityWarning: evaluateCardQuality(raw),
    duplicateMatch: findBestDuplicate(raw, notes, cards, decksMap),
  });

  const handleApplyRange = () => {
    const picked = parseRangeExpression(rangeInput, sourceUnits.length);
    if (picked.size === 0) return;
    setSourceUnits(prev => prev.map((u, idx) => ({ ...u, selected: picked.has(idx + 1) })));
  };

  const handleGenerate = async () => {
    const selectedUnits = sourceUnits.filter(u => u.selected);
    if (selectedUnits.length === 0) {
      alert('Pilih minimal 1 halaman/gambar/bagian terlebih dahulu.');
      return;
    }

    setIsGenerating(true);
    setGenErrors([]);
    setProgress({ current: 0, total: selectedUnits.length, label: 'Memulai...' });

    try {
      // Special Image Occlusion path
      if (style === 'image_occlusion') {
        const imgUnits = selectedUnits.filter(u => u.imageDataUrl);
        if (imgUnits.length === 0) {
          alert('Mode Image Occlusion memerlukan file gambar atau halaman PDF.');
          return;
        }
        for (let i = 0; i < imgUnits.length; i++) {
          const u = imgUnits[i];
          setProgress({ current: i + 1, total: imgUnits.length, label: u.label });
          try {
            const { base64, mimeType } = dataUrlToBase64(u.imageDataUrl!);
            const res = await fetch('/api/doc2anki/occlusion', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ imageBase64: base64, mimeType, headerHint: u.label }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Gagal mendeteksi label.');
            const draft = enrichDraft({
              id: `draft-occ-${Date.now()}-${i}`,
              sourceUnitId: u.id,
              sourceLabel: `${u.filename} — ${u.label}`,
              approved: true,
              kind: 'image_occlusion',
              fields: {
                Header: data.header || u.label,
                Extra: data.extra || `Sumber: ${u.filename} — ${u.label}`,
              },
              tags: [],
              occlusionMasks: data.masks || [],
              imageDataUrl: u.imageDataUrl,
            });
            setDrafts(prev => [...prev, draft]);
            setFocusedDraftId(prev => prev || draft.id);
          } catch (err: any) {
            setGenErrors(prev => [...prev, `${u.label}: ${err?.message || err}`]);
          }
        }
        showToast('Deteksi Image Occlusion selesai.');
        return;
      }

      // Multimodal SSE streaming path
      const payloadUnits = selectedUnits.map(u => {
        const out: Record<string, any> = {
          id: u.id,
          filename: u.filename,
          label: u.label,
          text: u.text,
        };
        if (u.imageDataUrl) {
          const { base64, mimeType } = dataUrlToBase64(u.imageDataUrl);
          out.imageBase64 = base64;
          out.mimeType = mimeType;
        }
        return out;
      });

      const response = await fetch('/api/doc2anki/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          units: payloadUnits,
          options: { style, density, language, customInstruction },
        }),
      });

      if (!response.ok || !response.body) {
        const errText = await response.text().catch(() => '');
        throw new Error(errText || `HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const evtStr of events) {
          const dataLine = evtStr
            .split('\n')
            .find(l => l.startsWith('data: '));
          if (!dataLine) continue;
          try {
            const evt = JSON.parse(dataLine.slice(6));
            if (evt.type === 'progress') {
              setProgress({ current: evt.current, total: evt.total, label: evt.label });
            } else if (evt.type === 'cards' && Array.isArray(evt.cards)) {
              const incoming: DraftCard[] = evt.cards.map((c: any, idx: number) =>
                enrichDraft({
                  id: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${idx}`,
                  sourceUnitId: evt.unitId,
                  sourceLabel: evt.label,
                  approved: true,
                  kind: c.kind,
                  fields: c.fields || {},
                  tags: Array.isArray(c.tags) ? c.tags : [],
                })
              );
              setDrafts(prev => [...prev, ...incoming]);
              if (incoming.length > 0) {
                setFocusedDraftId(prev => prev || incoming[0].id);
              }
            } else if (evt.type === 'unit_error') {
              setGenErrors(prev => [...prev, `${evt.label}: ${evt.error}`]);
            } else if (evt.type === 'done') {
              showToast(`Selesai! ${evt.totalCards} draft kartu berhasil dibuat.`);
            }
          } catch {}
        }
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal menjalankan Doc2Anki.');
    } finally {
      setIsGenerating(false);
      setProgress(null);
    }
  };

  const handleSplitDraft = async (draft: DraftCard) => {
    try {
      setSplittingDraftId(draft.id);
      const res = await fetch('/api/doc2anki/split', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: draft.kind, fields: draft.fields }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Gagal memecah kartu.');
      const replacements: DraftCard[] = (data.cards || []).map((c: any, idx: number) =>
        enrichDraft({
          id: `draft-split-${Date.now()}-${idx}`,
          sourceUnitId: draft.sourceUnitId,
          sourceLabel: draft.sourceLabel,
          approved: true,
          kind: c.kind,
          fields: c.fields || {},
          tags: [...draft.tags],
        })
      );
      if (replacements.length > 0) {
        setDrafts(prev => {
          const idx = prev.findIndex(d => d.id === draft.id);
          if (idx === -1) return prev;
          const next = [...prev];
          next.splice(idx, 1, ...replacements);
          return next;
        });
        setFocusedDraftId(replacements[0].id);
        showToast(`Kartu dipecah menjadi ${replacements.length} kartu atomik.`);
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal memecah kartu.');
    } finally {
      setSplittingDraftId(null);
    }
  };

  const handleRedetectOcclusion = async (draft: DraftCard) => {
    if (!draft.imageDataUrl) return;
    try {
      setDetectingOccDraftId(draft.id);
      const { base64, mimeType } = dataUrlToBase64(draft.imageDataUrl);
      const res = await fetch('/api/doc2anki/occlusion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: base64,
          mimeType,
          headerHint: draft.fields.Header || draft.sourceLabel,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Gagal deteksi label.');
      setDrafts(prev =>
        prev.map(d =>
          d.id === draft.id
            ? enrichDraft({
                ...d,
                occlusionMasks: data.masks || [],
                fields: {
                  ...d.fields,
                  Header: data.header || d.fields.Header,
                  Extra: data.extra || d.fields.Extra,
                },
              })
            : d
        )
      );
      showToast(`${(data.masks || []).length} kotak label terdeteksi.`);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal mendeteksi label.');
    } finally {
      setDetectingOccDraftId(null);
    }
  };

  const resolveTargetDeck = async (): Promise<Deck> => {
    if (newDeckName.trim()) {
      const created = await createDeck({ name: newDeckName.trim(), description: 'Dibuat dari Doc2Anki Studio' });
      setTargetDeckId(created.id);
      setNewDeckName('');
      return created;
    }
    const existing = activeDecks.find(d => d.id === targetDeckId) || activeDecks[0];
    if (existing) return existing;
    return createDeck({ name: 'Doc2Anki Imports', description: 'Deck otomatis Doc2Anki' });
  };

  const handlePublishToApp = async () => {
    const approved = drafts.filter(d => d.approved);
    if (approved.length === 0) {
      alert('Tidak ada draft yang dicentang (Approve).');
      return;
    }
    try {
      setIsPublishing(true);
      const deck = await resolveTargetDeck();
      const extraTags = batchTags.split(/[,\s]+/).map(t => t.trim()).filter(Boolean);
      let cardsCreated = 0;

      for (const d of approved) {
        const mediaRefs: string[] = [];
        if (d.kind === 'image_occlusion' && d.imageDataUrl) {
          const { base64, mimeType } = dataUrlToBase64(d.imageDataUrl);
          const blob = base64ToBlob(base64, mimeType);
          const hash = await saveMediaBlob(blob, `occlusion-${Date.now()}.jpg`);
          mediaRefs.push(hash);
        }
        const mergedTags = Array.from(new Set([...d.tags, ...extraTags]));
        const created = await createNoteWithCards({
          deckId: deck.id,
          noteTypeId: kindToNoteTypeId(d.kind),
          fields: d.fields,
          tags: mergedTags,
          mediaRefs,
          occlusionMasks: d.occlusionMasks,
          sourceMeta: { filename: d.sourceLabel, sourceType: 'doc2anki' },
        });
        cardsCreated += created.cards.length;
      }

      setDrafts(prev => prev.filter(d => !d.approved));
      showToast(`${approved.length} note (${cardsCreated} kartu) disimpan ke "${deck.name}"!`);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal menyimpan draft.');
    } finally {
      setIsPublishing(false);
    }
  };

  const handleDownloadDraftsApkg = async () => {
    const approved = drafts.filter(d => d.approved);
    if (approved.length === 0) {
      alert('Tidak ada draft yang dicentang (Approve).');
      return;
    }
    try {
      setIsPublishing(true);
      const now = Date.now();
      const deckName = newDeckName.trim() || decksMap.get(targetDeckId)?.name || 'Doc2Anki Export';
      const deck: Deck = {
        id: 'temp-export-deck',
        name: deckName,
        description: 'Diekspor dari Doc2Anki Studio',
        presetId: 'preset-default',
        createdAt: now,
        updatedAt: now,
      };
      const extraTags = batchTags.split(/[,\s]+/).map(t => t.trim()).filter(Boolean);
      const tempNotes: Note[] = [];
      const tempCards: Card[] = [];
      const mediaBlobs: MediaBlob[] = [];

      approved.forEach((d, idx) => {
        const nid = `tmp-n-${idx}`;
        const mediaRefs: string[] = [];
        if (d.kind === 'image_occlusion' && d.imageDataUrl) {
          const { base64, mimeType } = dataUrlToBase64(d.imageDataUrl);
          const blob = base64ToBlob(base64, mimeType);
          const fname = `occ_${idx}.jpg`;
          mediaBlobs.push({ hash: fname, filename: fname, mimeType, size: blob.size, blob, createdAt: now });
          mediaRefs.push(fname);
        }
        tempNotes.push({
          id: nid,
          guid: `guid-${now}-${idx}`,
          noteTypeId: kindToNoteTypeId(d.kind),
          fields: d.fields,
          tags: Array.from(new Set([...d.tags, ...extraTags])),
          mediaRefs,
          occlusionMasks: d.occlusionMasks,
          createdAt: now,
          updatedAt: now,
        });
        const cardCount = d.kind === 'basic_reversed' ? 2 : 1;
        for (let ord = 0; ord < cardCount; ord++) {
          tempCards.push({
            id: `tmp-c-${idx}-${ord}`,
            noteId: nid,
            deckId: deck.id,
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
          });
        }
      });

      const bytes = await exportToApkg({
        decks: [deck],
        notes: tempNotes,
        cards: tempCards,
        noteTypes,
        mediaBlobs,
        includeScheduling: false,
      });
      downloadApkgBlob(bytes, `${deckName.replace(/[^a-zA-Z0-9_-]+/g, '_')}.apkg`);
      showToast(`${approved.length} draft diekspor ke .apkg!`);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal ekspor .apkg.');
    } finally {
      setIsPublishing(false);
    }
  };

  const handlePushDraftsAnkiConnect = async () => {
    const approved = drafts.filter(d => d.approved);
    if (approved.length === 0) return;
    try {
      setIsPublishing(true);
      const deckName = newDeckName.trim() || decksMap.get(targetDeckId)?.name || 'Doc2Anki Export';
      const now = Date.now();
      const extraTags = batchTags.split(/[,\s]+/).map(t => t.trim()).filter(Boolean);
      const tempNotes: Note[] = approved.map((d, idx) => ({
        id: `ac-${idx}`,
        guid: `ac-${idx}`,
        noteTypeId: kindToNoteTypeId(d.kind),
        fields: d.fields,
        tags: Array.from(new Set([...d.tags, ...extraTags])),
        mediaRefs: [],
        createdAt: now,
        updatedAt: now,
      }));
      const res = await pushDeckToAnkiDesktop({
        deck: {
          id: 'tmp',
          name: deckName,
          description: '',
          presetId: 'preset-default',
          createdAt: now,
          updatedAt: now,
        },
        notes: tempNotes,
        noteTypes,
      });
      showToast(
        `Anki Desktop: ${res.added} kartu ditambahkan, ${res.skippedDuplicates} duplikat dilewati${res.synced ? ' & tersinkron!' : '.'}`
      );
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal push ke Anki Desktop.');
    } finally {
      setIsPublishing(false);
    }
  };

  const handleBatchTextImport = async () => {
    const deckId = targetDeckId || activeDecks[0]?.id;
    if (!deckId || !batchText.trim()) return;
    const tagList = batchTags.split(/[,\s]+/).map(t => t.trim()).filter(Boolean);
    const lines = batchText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    let nCount = 0;
    let cCount = 0;
    for (const line of lines) {
      if (batchMode === 'cloze') {
        const res = await createNoteWithCards({
          deckId,
          noteTypeId: 'nt-cloze',
          fields: { Text: line, Extra: '' },
          tags: tagList,
          sourceMeta: { sourceType: 'manual' },
        });
        nCount++;
        cCount += res.cards.length;
      } else {
        const parts = line.split(/\s*\|\s*|\t/);
        if (parts.length < 2) continue;
        const res = await createNoteWithCards({
          deckId,
          noteTypeId: 'nt-basic',
          fields: { Front: parts[0], Back: parts[1], Extra: parts.slice(2).join(' | ') },
          tags: tagList,
          sourceMeta: { sourceType: 'manual' },
        });
        nCount++;
        cCount += res.cards.length;
      }
    }
    setBatchText('');
    showToast(`Berhasil mengimpor ${nCount} note (${cCount} kartu).`);
  };

  const focusedDraft = drafts.find(d => d.id === focusedDraftId) || drafts[0] || null;
  const focusedSource = focusedDraft
    ? sourceUnits.find(u => u.id === focusedDraft.sourceUnitId)
    : undefined;
  const approvedCount = drafts.filter(d => d.approved).length;
  const selectedUnitCount = sourceUnits.filter(u => u.selected).length;

  return (
    <div className="space-y-6">
      {notice && (
        <div className="fixed bottom-5 right-5 z-50 bg-emerald-500 text-black text-xs font-bold px-4 py-2.5 rounded-xl shadow-2xl">
          {notice}
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-white tracking-tight">Doc2Anki Studio</h2>
          <p className="text-xs text-zinc-400 mt-1">
            Konversi foto catatan, kamera, PDF (native/scan), DOCX, PPTX, atau Markdown menjadi flashcard atomik &amp; Image Occlusion.
          </p>
        </div>

        <div className="inline-flex bg-zinc-950 border border-zinc-900 p-1 rounded-xl self-start">
          <button
            onClick={() => setModeTab('studio')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
              modeTab === 'studio' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            AI Studio (Foto/Dokumen)
          </button>
          <button
            onClick={() => setModeTab('batch')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
              modeTab === 'batch' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Quick Text Batch
          </button>
        </div>
      </div>

      {modeTab === 'batch' ? (
        <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-6 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <select
              value={targetDeckId || activeDecks[0]?.id || ''}
              onChange={e => setTargetDeckId(e.target.value)}
              className="px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none"
            >
              {activeDecks.map(d => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
            <select
              value={batchMode}
              onChange={e => setBatchMode(e.target.value as 'basic' | 'cloze')}
              className="px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none"
            >
              <option value="basic">Basic (Depan | Belakang | Extra)</option>
              <option value="cloze">Cloze (1 kalimat per baris)</option>
            </select>
            <input
              type="text"
              value={batchTags}
              onChange={e => setBatchTags(e.target.value)}
              placeholder="Tags..."
              className="px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none"
            />
          </div>
          <textarea
            rows={7}
            value={batchText}
            onChange={e => setBatchText(e.target.value)}
            placeholder={
              batchMode === 'basic'
                ? 'Ibu kota Jepang | Tokyo | Pulau Honshu\nEnergi kinetik | $E_k = \\frac{1}{2}mv^2$'
                : '{{c1::Fotosintesis}} terjadi di {{c2::kloroplas}}.'
            }
            className="w-full px-3.5 py-3 rounded-xl bg-zinc-900 border border-zinc-800 text-sm font-mono text-zinc-100 outline-none focus:border-emerald-500"
          />
          <div className="flex justify-end">
            <button
              onClick={handleBatchTextImport}
              disabled={!batchText.trim()}
              className="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs disabled:opacity-40"
            >
              Impor ke Deck
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* STAGE 1: Upload & Pre-flight */}
          <div
            onDragOver={e => e.preventDefault()}
            onDrop={e => {
              e.preventDefault();
              ingestFiles(Array.from(e.dataTransfer.files || []));
            }}
            className="bg-zinc-950 border-2 border-dashed border-zinc-800 hover:border-emerald-600/60 rounded-3xl p-6 text-center transition space-y-4"
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,.pdf,.docx,.pptx,.md,.txt,.csv"
              onChange={e => {
                ingestFiles(Array.from(e.target.files || []));
                e.target.value = '';
              }}
              className="hidden"
            />
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              onChange={e => {
                ingestFiles(Array.from(e.target.files || []));
                e.target.value = '';
              }}
              className="hidden"
            />

            <div className="w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-700/40 text-emerald-400 mx-auto flex items-center justify-center">
              {isParsing ? <Loader2 className="w-6 h-6 animate-spin" /> : <Upload className="w-6 h-6" />}
            </div>

            <div className="space-y-1">
              <p className="text-sm font-bold text-white">
                {parseMessage || 'Drop Foto, PDF, DOCX, PPTX, atau tekan Ctrl+V untuk Paste Screenshot'}
              </p>
              <p className="text-xs text-zinc-500">
                Ekstraksi teks &amp; render halaman berjalan 100% lokal di perangkat Anda (maks. 40 hal PDF per file).
              </p>
            </div>

            <div className="flex flex-wrap justify-center gap-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isParsing}
                className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs"
              >
                <FileText className="w-4 h-4" />
                <span>Pilih File</span>
              </button>
              <button
                type="button"
                onClick={() => cameraInputRef.current?.click()}
                disabled={isParsing}
                className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 font-semibold text-xs"
              >
                <Camera className="w-4 h-4 text-cyan-400" />
                <span>Ambil Foto (Kamera)</span>
              </button>
            </div>
          </div>

          {/* Parsed Source Units Grid + Config */}
          {sourceUnits.length > 0 && (
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs font-bold text-zinc-200">
                  Sumber Terbaca: {selectedUnitCount} / {sourceUnits.length} dipilih
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <input
                    type="text"
                    value={rangeInput}
                    onChange={e => setRangeInput(e.target.value)}
                    placeholder="Rentang (mis: 1-3, 5)"
                    className="w-36 px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-200 font-mono outline-none"
                  />
                  <button
                    onClick={handleApplyRange}
                    className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
                  >
                    Terapkan
                  </button>
                  <button
                    onClick={() => setSourceUnits(prev => prev.map(u => ({ ...u, selected: true })))}
                    className="px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400"
                  >
                    Semua
                  </button>
                  <button
                    onClick={() => setSourceUnits(prev => prev.map(u => ({ ...u, selected: false })))}
                    className="px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400"
                  >
                    Kosongkan
                  </button>
                  <button
                    onClick={() => setSourceUnits([])}
                    className="px-2.5 py-1 rounded-lg text-rose-400 hover:bg-rose-950/30"
                  >
                    Reset File
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2.5 max-h-[240px] overflow-y-auto custom-scrollbar pr-1">
                {sourceUnits.map((u, idx) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() =>
                      setSourceUnits(prev =>
                        prev.map(it => (it.id === u.id ? { ...it, selected: !it.selected } : it))
                      )
                    }
                    className={`rounded-xl border p-2 text-left transition space-y-1.5 ${
                      u.selected
                        ? 'border-emerald-500/80 bg-emerald-950/20'
                        : 'border-zinc-800 bg-zinc-900/40 opacity-50'
                    }`}
                  >
                    {u.imageDataUrl ? (
                      <img
                        src={u.imageDataUrl}
                        alt={u.label}
                        className="w-full h-20 object-cover rounded-lg bg-black"
                      />
                    ) : (
                      <div className="w-full h-20 rounded-lg bg-zinc-900 p-2 text-[9px] text-zinc-400 overflow-hidden leading-snug">
                        {u.text?.slice(0, 140)}
                      </div>
                    )}
                    <div className="flex items-center justify-between text-[10px] font-mono">
                      <span className="truncate text-zinc-200">
                        #{idx + 1} {u.label}
                      </span>
                      {u.imageDataUrl && <FileImage className="w-3 h-3 text-cyan-400 shrink-0" />}
                    </div>
                  </button>
                ))}
              </div>

              {/* Config Bar */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t border-zinc-900">
                <div className="space-y-1">
                  <label className="text-[11px] text-zinc-400">Gaya Kartu</label>
                  <select
                    value={style}
                    onChange={e => setStyle(e.target.value as any)}
                    className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white"
                  >
                    <option value="auto">Auto (Campuran Cerdas)</option>
                    <option value="basic">Basic Q&amp;A</option>
                    <option value="basic_reversed">Basic &amp; Reversed</option>
                    <option value="cloze">Cloze Deletion</option>
                    <option value="image_occlusion">Image Occlusion (Diagram)</option>
                    <option value="japanese_vocab">Japanese Vocab</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-zinc-400">Kepadatan</label>
                  <select
                    value={density}
                    onChange={e => setDensity(e.target.value as any)}
                    disabled={style === 'image_occlusion'}
                    className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white disabled:opacity-40"
                  >
                    <option value="high_yield">High-Yield (Inti Ujian)</option>
                    <option value="balanced">Seimbang</option>
                    <option value="exhaustive">Mendalam (Detail)</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-zinc-400">Bahasa Output</label>
                  <select
                    value={language}
                    onChange={e => setLanguage(e.target.value as any)}
                    disabled={style === 'image_occlusion'}
                    className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white disabled:opacity-40"
                  >
                    <option value="id">Bahasa Indonesia</option>
                    <option value="same">Ikuti Dokumen</option>
                    <option value="en">English</option>
                    <option value="bilingual">Bilingual (ID + EN)</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-zinc-400">Instruksi Opsional</label>
                  <input
                    type="text"
                    value={customInstruction}
                    onChange={e => setCustomInstruction(e.target.value)}
                    placeholder="mis: Fokus rumus & dosis"
                    className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                {progress ? (
                  <div className="flex-1 min-w-[200px] space-y-1">
                    <div className="flex justify-between text-[11px] font-mono text-emerald-300">
                      <span>Memproses {progress.label}...</span>
                      <span>{progress.current}/{progress.total}</span>
                    </div>
                    <div className="h-2 rounded-full bg-zinc-900 overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 transition-all"
                        style={{ width: `${Math.round((progress.current / Math.max(1, progress.total)) * 100)}%` }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="text-[11px] text-zinc-500">
                    Hasil akan masuk ke Staging Workbench di bawah untuk ditinjau sebelum disimpan.
                  </div>
                )}

                <button
                  onClick={handleGenerate}
                  disabled={isGenerating || selectedUnitCount === 0}
                  className="inline-flex items-center space-x-2 px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs transition disabled:opacity-40"
                >
                  {isGenerating ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Sparkles className="w-4 h-4" />
                  )}
                  <span>Generate Flashcard dengan AI</span>
                </button>
              </div>

              {genErrors.length > 0 && (
                <div className="bg-rose-950/30 border border-rose-800/50 rounded-xl p-3 text-xs text-rose-300 space-y-1">
                  {genErrors.map((err, i) => (
                    <div key={i}>• {err}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* STAGE 2: Split-Pane Staging & QA Workbench */}
          {drafts.length > 0 && (
            <div className="space-y-4">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <h3 className="text-lg font-bold text-white flex items-center space-x-2">
                  <Layers className="w-5 h-5 text-emerald-400" />
                  <span>QA Workbench ({approvedCount}/{drafts.length} Disetujui)</span>
                </h3>
                <div className="flex items-center gap-2 text-xs">
                  <button
                    onClick={() => setDrafts(prev => prev.map(d => ({ ...d, approved: true })))}
                    className="px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
                  >
                    Approve Semua
                  </button>
                  <button
                    onClick={() => {
                      const d = enrichDraft({
                        id: `draft-man-${Date.now()}`,
                        sourceUnitId: sourceUnits[0]?.id || '',
                        sourceLabel: 'Manual',
                        approved: true,
                        kind: 'basic',
                        fields: { Front: '', Back: '', Extra: '' },
                        tags: [],
                      });
                      setDrafts(prev => [d, ...prev]);
                      setFocusedDraftId(d.id);
                    }}
                    className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
                  >
                    <Plus className="w-3 h-3" />
                    <span>Draft Manual</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-[360px_1fr] gap-4 items-start">
                {/* Left: Source Preview */}
                <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-3 lg:sticky lg:top-20 max-h-[600px] overflow-y-auto custom-scrollbar">
                  <div className="text-[11px] font-mono uppercase tracking-wider text-zinc-500">
                    Pratinjau Sumber: {focusedDraft?.sourceLabel || '-'}
                  </div>
                  {focusedSource?.imageDataUrl ? (
                    <img
                      src={focusedSource.imageDataUrl}
                      alt={focusedSource.label}
                      className="w-full h-auto rounded-xl border border-zinc-800 bg-black"
                    />
                  ) : focusedSource?.text ? (
                    <div className="text-xs text-zinc-300 leading-relaxed whitespace-pre-wrap bg-zinc-900/50 rounded-xl p-3">
                      {focusedSource.text}
                    </div>
                  ) : (
                    <p className="text-xs text-zinc-500">Pilih draft kartu di sebelah kanan untuk melihat sumbernya.</p>
                  )}
                </div>

                {/* Right: Draft Cards List */}
                <div className="space-y-3">
                  {drafts.map(draft => {
                    const isFocused = focusedDraft?.id === draft.id;
                    return (
                      <div
                        key={draft.id}
                        onClick={() => setFocusedDraftId(draft.id)}
                        className={`bg-zinc-950 border rounded-2xl p-4 space-y-3 transition ${
                          isFocused ? 'border-emerald-600/70' : 'border-zinc-900'
                        } ${!draft.approved ? 'opacity-50' : ''}`}
                      >
                        {/* Draft Header */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center space-x-2.5">
                            <input
                              type="checkbox"
                              checked={draft.approved}
                              onChange={e =>
                                setDrafts(prev =>
                                  prev.map(d =>
                                    d.id === draft.id ? { ...d, approved: e.target.checked } : d
                                  )
                                )
                              }
                              className="w-4 h-4 accent-emerald-500"
                            />
                            <select
                              value={draft.kind}
                              onChange={e => {
                                const nk = e.target.value as DraftCardKind;
                                setDrafts(prev =>
                                  prev.map(d => {
                                    if (d.id !== draft.id) return d;
                                    const nf: Record<string, string> =
                                      nk === 'cloze'
                                        ? {
                                            Text: d.fields.Text || d.fields.Front || '',
                                            Extra: d.fields.Extra || '',
                                          }
                                        : {
                                            Front: d.fields.Front || d.fields.Text || '',
                                            Back: d.fields.Back || '',
                                            Extra: d.fields.Extra || '',
                                          };
                                    return enrichDraft({ ...d, kind: nk, fields: nf });
                                  })
                                );
                              }}
                              className="px-2 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-[11px] font-mono text-zinc-200"
                            >
                              <option value="basic">Basic</option>
                              <option value="basic_reversed">Basic &amp; Reversed</option>
                              <option value="cloze">Cloze</option>
                              <option value="japanese_vocab">Japanese Vocab</option>
                              {draft.imageDataUrl && (
                                <option value="image_occlusion">Image Occlusion</option>
                              )}
                            </select>
                            <span className="text-[10px] font-mono text-zinc-500">
                              {draft.sourceLabel}
                            </span>
                          </div>

                          <div className="flex items-center space-x-1.5">
                            {draft.kind !== 'image_occlusion' && (
                              <button
                                type="button"
                                onClick={() => handleSplitDraft(draft)}
                                disabled={splittingDraftId === draft.id}
                                className="inline-flex items-center space-x-1 px-2 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-[10px] text-cyan-300"
                                title="Pecah kartu ini menjadi beberapa kartu atomik dengan AI"
                              >
                                {splittingDraftId === draft.id ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Scissors className="w-3 h-3" />
                                )}
                                <span>Pecah Atomik</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setDrafts(prev => prev.filter(d => d.id !== draft.id))}
                              className="p-1.5 rounded-lg text-zinc-500 hover:text-rose-400 hover:bg-zinc-900"
                              title="Hapus draft"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        {/* Warnings */}
                        {(draft.duplicateMatch || draft.qualityWarning) && (
                          <div className="flex flex-wrap gap-2 text-[11px]">
                            {draft.duplicateMatch && (
                              <span className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-amber-950/50 border border-amber-800/60 text-amber-300">
                                <AlertTriangle className="w-3 h-3" />
                                <span>
                                  Mirip di &quot;{draft.duplicateMatch.deckName}&quot; ({Math.round(draft.duplicateMatch.score * 100)}%)
                                </span>
                              </span>
                            )}
                            {draft.qualityWarning && (
                              <span className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-rose-950/40 border border-rose-800/50 text-rose-300">
                                <AlertTriangle className="w-3 h-3" />
                                <span>{draft.qualityWarning}</span>
                              </span>
                            )}
                          </div>
                        )}

                        {/* Field Editors */}
                        {draft.kind === 'image_occlusion' && draft.imageDataUrl ? (
                          <div className="space-y-3">
                            <input
                              type="text"
                              value={draft.fields.Header || ''}
                              onChange={e =>
                                setDrafts(prev =>
                                  prev.map(d =>
                                    d.id === draft.id
                                      ? { ...d, fields: { ...d.fields, Header: e.target.value } }
                                      : d
                                  )
                                )
                              }
                              placeholder="Judul Diagram..."
                              className="w-full px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white"
                            />
                            <OcclusionCanvasEditor
                              imageDataUrl={draft.imageDataUrl}
                              masks={draft.occlusionMasks || []}
                              onAutoDetect={() => handleRedetectOcclusion(draft)}
                              isDetecting={detectingOccDraftId === draft.id}
                              onChange={nextMasks =>
                                setDrafts(prev =>
                                  prev.map(d =>
                                    d.id === draft.id
                                      ? enrichDraft({ ...d, occlusionMasks: nextMasks })
                                      : d
                                  )
                                )
                              }
                            />
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                            {Object.keys(draft.fields).map(fname => (
                              <div
                                key={fname}
                                className={
                                  fname === 'Text' || fname === 'Extra' ? 'md:col-span-2' : ''
                                }
                              >
                                <label className="text-[10px] font-mono text-zinc-500 block mb-1">
                                  {fname}
                                </label>
                                <textarea
                                  rows={fname === 'Extra' ? 1 : 2}
                                  value={draft.fields[fname] || ''}
                                  onChange={e => {
                                    const val = e.target.value;
                                    setDrafts(prev =>
                                      prev.map(d =>
                                        d.id === draft.id
                                          ? enrichDraft({
                                              ...d,
                                              fields: { ...d.fields, [fname]: val },
                                            })
                                          : d
                                      )
                                    );
                                  }}
                                  className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-100 outline-none focus:border-emerald-500"
                                />
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* STAGE 3: Sticky Publish / Export Bar */}
              <div className="sticky bottom-3 z-30 bg-zinc-950/95 backdrop-blur-xl border border-emerald-800/50 rounded-2xl p-4 shadow-2xl flex flex-col lg:flex-row lg:items-center gap-3 justify-between">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <select
                    value={targetDeckId || activeDecks[0]?.id || ''}
                    onChange={e => setTargetDeckId(e.target.value)}
                    className="px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-700 text-white"
                  >
                    {activeDecks.map(d => (
                      <option key={d.id} value={d.id}>{d.name}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={newDeckName}
                    onChange={e => setNewDeckName(e.target.value)}
                    placeholder="atau Deck Baru (Induk::Anak)"
                    className="w-48 px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-700 text-white outline-none focus:border-emerald-500"
                  />
                  <input
                    type="text"
                    value={batchTags}
                    onChange={e => setBatchTags(e.target.value)}
                    placeholder="Tags batch..."
                    className="w-40 px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 font-mono outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={handleDownloadDraftsApkg}
                    disabled={isPublishing || approvedCount === 0}
                    className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-violet-300 font-semibold text-xs disabled:opacity-40"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download .apkg</span>
                  </button>
                  <button
                    onClick={handlePushDraftsAnkiConnect}
                    disabled={isPublishing || approvedCount === 0}
                    className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-cyan-300 font-semibold text-xs disabled:opacity-40"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Push Anki Desktop</span>
                  </button>
                  <button
                    onClick={handlePublishToApp}
                    disabled={isPublishing || approvedCount === 0}
                    className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs disabled:opacity-40"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Simpan {approvedCount} Note ke Deck</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
