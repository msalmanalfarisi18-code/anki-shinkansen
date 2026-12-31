import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Ban,
  CheckCircle2,
  Edit3,
  EyeOff,
  Flag,
  Info,
  RotateCcw,
  Volume2,
  X,
} from 'lucide-react';
import RichContent, { renderClozeParts } from '../../components/common/RichContent';
import { ankiDb } from '../../db/database';
import {
  buryCard,
  buryNoteCards,
  recordCardReview,
  undoReview,
  updateCard,
  updateNoteAndSyncCards,
} from '../../db/repository';
import {
  buildFilteredStudyQueue,
  buildStudyQueue,
  getCardRetrievability,
  previewIntervals,
  scheduleCardReview,
} from '../../engine/scheduler';
import type {
  Card,
  CardFlag,
  Deck,
  DeckPreset,
  Note,
  NoteType,
  RevlogEntry,
  RevlogRating,
} from '../../types/anki';

export interface FilteredStudyConfig {
  title: string;
  query: string;
  limit: number;
  order: 'due' | 'retrievabilityDescending' | 'lapsesDescending' | 'random';
  previewOnly: boolean;
}

export const FLAG_META: Record<CardFlag, { label: string; color: string; dot: string }> = {
  0: { label: 'Tanpa Flag', color: 'text-zinc-500', dot: 'bg-zinc-600' },
  1: { label: 'Merah', color: 'text-rose-400', dot: 'bg-rose-500' },
  2: { label: 'Oranye', color: 'text-orange-400', dot: 'bg-orange-500' },
  3: { label: 'Hijau', color: 'text-emerald-400', dot: 'bg-emerald-500' },
  4: { label: 'Biru', color: 'text-blue-400', dot: 'bg-blue-500' },
  5: { label: 'Pink', color: 'text-pink-400', dot: 'bg-pink-500' },
  6: { label: 'Turquoise', color: 'text-cyan-400', dot: 'bg-cyan-400' },
  7: { label: 'Ungu', color: 'text-violet-400', dot: 'bg-violet-500' },
};

interface AnkiReviewerProps {
  deckId?: string | null;
  filteredConfig?: FilteredStudyConfig | null;
  decks: Deck[];
  cards: Card[];
  notes: Note[];
  noteTypes: NoteType[];
  presets: DeckPreset[];
  revlog: RevlogEntry[];
  onClose: () => void;
}

interface UndoEntry {
  previousCard: Card;
  revlogId?: string;
  queueSnapshot: Card[];
}

function ImageOcclusionRenderer({
  note,
  activeOrd,
  reveal,
}: {
  note: Note;
  activeOrd: number;
  reveal: boolean;
}) {
  const [imgSrc, setImgSrc] = useState<string | null>(null);

  useEffect(() => {
    let url: string | null = null;
    let active = true;
    const rawRef = note.mediaRefs?.[0] || note.fields.Image || '';
    if (!rawRef) return;
    if (/^(https?:|data:|\/)/i.test(rawRef)) {
      setImgSrc(rawRef);
      return;
    }
    ankiDb.mediaBlobs.get(rawRef).then(mb => {
      if (!active || !mb) return;
      url = URL.createObjectURL(mb.blob);
      setImgSrc(url);
    });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [note.mediaRefs, note.fields.Image]);

  const masks = note.occlusionMasks || [];
  const activeCloze = activeOrd + 1;

  return (
    <div className="space-y-2 w-full max-w-2xl">
      {note.fields.Header && (
        <div className="text-xs font-mono uppercase tracking-wider text-zinc-400">
          {note.fields.Header}
        </div>
      )}
      {imgSrc ? (
        <div className="relative inline-block w-full rounded-2xl overflow-hidden border border-zinc-800 bg-black">
          <img src={imgSrc} alt="Occlusion diagram" className="w-full h-auto block" />
          <svg
            viewBox="0 0 1 1"
            preserveAspectRatio="none"
            className="absolute inset-0 w-full h-full pointer-events-none"
          >
            {masks.map(m => {
              const isTarget = m.clozeIndex === activeCloze;
              if (isTarget && !reveal) {
                return (
                  <rect
                    key={m.id}
                    x={m.x}
                    y={m.y}
                    width={m.width}
                    height={m.height}
                    fill="#f59e0b"
                    stroke="#fef08a"
                    strokeWidth="0.006"
                  />
                );
              }
              if (isTarget && reveal) {
                return (
                  <rect
                    key={m.id}
                    x={m.x}
                    y={m.y}
                    width={m.width}
                    height={m.height}
                    fill="rgba(16,185,129,0.18)"
                    stroke="#34d399"
                    strokeWidth="0.006"
                  />
                );
              }
              return (
                <rect
                  key={m.id}
                  x={m.x}
                  y={m.y}
                  width={m.width}
                  height={m.height}
                  fill="#27272a"
                  stroke="#52525b"
                  strokeWidth="0.004"
                />
              );
            })}
          </svg>
        </div>
      ) : (
        <div className="p-8 rounded-2xl bg-zinc-900 text-zinc-500 text-xs">
          Gambar tidak ditemukan di penyimpanan lokal.
        </div>
      )}
    </div>
  );
}

export default function AnkiReviewer({
  deckId,
  filteredConfig,
  decks,
  cards,
  notes,
  noteTypes,
  presets,
  revlog,
  onClose,
}: AnkiReviewerProps) {
  const deck = deckId ? decks.find(d => d.id === deckId) : undefined;
  const preset =
    presets.find(p => p.id === (deck?.presetId || 'preset-default') && !p.deletedAt) ||
    presets[0];

  const [queue, setQueue] = useState<Card[]>(() => {
    if (!preset) return [];
    if (filteredConfig) {
      return buildFilteredStudyQueue(filteredConfig.query, {
        cards,
        notes,
        decks,
        noteTypes,
        preset,
        limit: filteredConfig.limit,
        order: filteredConfig.order,
      });
    }
    if (deckId) {
      return buildStudyQueue(decks, cards, deckId, preset, new Date(), revlog);
    }
    return [];
  });

  const [showAnswer, setShowAnswer] = useState(false);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [reviewedCount, setReviewedCount] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showInfoModal, setShowInfoModal] = useState(false);
  const [showFlagMenu, setShowFlagMenu] = useState(false);
  const [editFields, setEditFields] = useState<Record<string, string>>({});
  const [editTags, setEditTags] = useState('');
  const cardStartTimeRef = useRef<number>(Date.now());

  const notesMap = useMemo(() => new Map(notes.map(n => [n.id, n])), [notes]);
  const noteTypesMap = useMemo(() => new Map(noteTypes.map(nt => [nt.id, nt])), [noteTypes]);
  const decksMap = useMemo(() => new Map(decks.map(d => [d.id, d])), [decks]);

  const currentCard = queue[0] || null;
  const currentNote = currentCard ? notesMap.get(currentCard.noteId) : undefined;
  const currentNoteType = currentNote ? noteTypesMap.get(currentNote.noteTypeId) : undefined;

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2800);
  };

  useEffect(() => {
    cardStartTimeRef.current = Date.now();
  }, [currentCard?.id, currentCard?.reps]);

  const intervals = useMemo(() => {
    if (!currentCard || !preset) return null;
    if (filteredConfig?.previewOnly) {
      return { 1: 'preview', 2: 'preview', 3: 'preview', 4: 'preview' } as Record<
        RevlogRating,
        string
      >;
    }
    return previewIntervals(currentCard, preset);
  }, [currentCard, preset, filteredConfig?.previewOnly]);

  const counts = useMemo(
    () =>
      queue.reduce(
        (acc, c) => {
          if (c.state === 'New') acc.newCount++;
          else if (c.state === 'Learning' || c.state === 'Relearning') acc.learnCount++;
          else acc.dueCount++;
          return acc;
        },
        { newCount: 0, learnCount: 0, dueCount: 0 }
      ),
    [queue]
  );

  const speakJapanese = useCallback((text: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ja-JP';
    u.rate = 0.88;
    window.speechSynthesis.speak(u);
  }, []);

  const handleRate = useCallback(
    async (rating: RevlogRating) => {
      if (!currentCard || !preset) return;
      const queueSnapshot = [...queue];
      const previousCard = { ...currentCard };

      if (filteredConfig?.previewOnly) {
        setUndoStack(prev => [...prev.slice(-19), { previousCard, queueSnapshot }]);
        setReviewedCount(prev => prev + 1);
        setShowAnswer(false);
        setQueue(queue.slice(1));
        return;
      }

      const durationMs = Date.now() - cardStartTimeRef.current;
      const { updatedCard, revlog: newLog } = scheduleCardReview(
        currentCard,
        preset,
        rating,
        durationMs
      );
      await recordCardReview(updatedCard, newLog);

      if (updatedCard.isLeech && !currentCard.isLeech) {
        notify(
          preset.leechAction === 'suspend'
            ? 'Leech terdeteksi: kartu diberi tag leech & di-suspend.'
            : 'Leech terdeteksi: kartu diberi tag leech.'
        );
      }

      // Automatic Sibling Burying
      let buriedSiblingIds: string[] = [];
      const shouldBurySiblings =
        !filteredConfig &&
        ((currentCard.state === 'New' && preset.buryNewSiblings) ||
          (currentCard.state === 'Review' && preset.buryReviewSiblings));
      if (shouldBurySiblings) {
        buriedSiblingIds = await buryNoteCards(
          currentCard.noteId,
          preset.rolloverHour ?? 4,
          currentCard.id,
          'schedBuried'
        );
        if (buriedSiblingIds.length > 0) {
          notify(`${buriedSiblingIds.length} sibling card ditunda sampai besok.`);
        }
      }

      setUndoStack(prev => [
        ...prev.slice(-19),
        { previousCard, revlogId: newLog.id, queueSnapshot },
      ]);
      setReviewedCount(prev => prev + 1);
      setShowAnswer(false);

      const buriedSet = new Set(buriedSiblingIds);
      const remaining = queue.slice(1).filter(c => !buriedSet.has(c.id));
      if (
        updatedCard.queue !== 'suspended' &&
        (updatedCard.state === 'Learning' || updatedCard.state === 'Relearning')
      ) {
        const insertIdx = Math.min(remaining.length, rating === 1 ? 2 : 5);
        remaining.splice(insertIdx, 0, updatedCard);
      }
      setQueue(remaining);
    },
    [currentCard, preset, queue, filteredConfig]
  );

  const handleUndo = useCallback(async () => {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    if (last.revlogId) {
      await undoReview(last.previousCard, last.revlogId);
    }
    setUndoStack(prev => prev.slice(0, -1));
    setQueue(last.queueSnapshot);
    setReviewedCount(prev => Math.max(0, prev - 1));
    setShowAnswer(false);
    notify('Review terakhir dibatalkan.');
  }, [undoStack]);

  const handleSuspend = useCallback(async () => {
    if (!currentCard) return;
    await updateCard(currentCard.id, { queue: 'suspended' });
    setQueue(prev => prev.slice(1));
    setShowAnswer(false);
    notify('Kartu di-suspend.');
  }, [currentCard]);

  const handleBuryCard = useCallback(async () => {
    if (!currentCard || !preset) return;
    await buryCard(currentCard.id, preset.rolloverHour ?? 4, 'userBuried');
    setQueue(prev => prev.slice(1));
    setShowAnswer(false);
    notify('Kartu di-bury sampai rollover berikutnya.');
  }, [currentCard, preset]);

  const handleBuryNote = useCallback(async () => {
    if (!currentCard || !preset) return;
    const buried = await buryNoteCards(currentCard.noteId, preset.rolloverHour ?? 4, undefined, 'userBuried');
    const buriedSet = new Set([currentCard.id, ...buried]);
    setQueue(prev => prev.filter(c => !buriedSet.has(c.id)));
    setShowAnswer(false);
    notify(`Seluruh kartu note ini di-bury (${buriedSet.size}).`);
  }, [currentCard, preset]);

  const handleSetFlag = useCallback(
    async (flag: CardFlag) => {
      if (!currentCard) return;
      await updateCard(currentCard.id, { flags: flag });
      setQueue(prev => prev.map((c, idx) => (idx === 0 ? { ...c, flags: flag } : c)));
      setShowFlagMenu(false);
      notify(`Flag diset: ${FLAG_META[flag].label}`);
    },
    [currentCard]
  );

  const openQuickEdit = useCallback(() => {
    if (!currentNote) return;
    setEditFields({ ...currentNote.fields });
    setEditTags((currentNote.tags || []).join(', '));
    setShowEditModal(true);
  }, [currentNote]);

  const saveQuickEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentNote) return;
    const tags = editTags
      .split(/[,\s]+/)
      .map(t => t.trim())
      .filter(Boolean);
    await updateNoteAndSyncCards(currentNote.id, { fields: editFields, tags });
    setShowEditModal(false);
    notify('Perubahan note disimpan.');
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        showEditModal ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && /^[0-7]$/.test(e.key)) {
        e.preventDefault();
        handleSetFlag(parseInt(e.key, 10) as CardFlag);
        return;
      }
      if (e.key === 'Escape') {
        setShowInfoModal(false);
        setShowFlagMenu(false);
        return;
      }
      if (!currentCard) return;
      if (!showAnswer && (e.code === 'Space' || e.key === 'Enter')) {
        e.preventDefault();
        setShowAnswer(true);
        return;
      }
      if (showAnswer && ['1', '2', '3', '4'].includes(e.key)) {
        e.preventDefault();
        handleRate(parseInt(e.key, 10) as RevlogRating);
        return;
      }
      if (e.key === '!') {
        e.preventDefault();
        handleSuspend();
      } else if (e.key === '@') {
        e.preventDefault();
        handleBuryCard();
      } else if (e.key === '-') {
        e.preventDefault();
        handleBuryNote();
      } else if (e.key.toLowerCase() === 'e') {
        e.preventDefault();
        openQuickEdit();
      } else if (e.key.toLowerCase() === 'i') {
        e.preventDefault();
        setShowInfoModal(v => !v);
      } else if (e.key.toLowerCase() === 'r' && currentNote) {
        const f = currentNote.fields || {};
        if (currentNoteType?.kind === 'japanese_vocab' || currentNoteType?.kind === 'japanese_bunpou') {
          speakJapanese(f.Reading || f.Word || f.Pattern || '');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    showEditModal,
    currentCard,
    currentNote,
    currentNoteType,
    showAnswer,
    handleUndo,
    handleSetFlag,
    handleRate,
    handleSuspend,
    handleBuryCard,
    handleBuryNote,
    openQuickEdit,
    speakJapanese,
  ]);

  const cardHistory = useMemo(() => {
    if (!currentCard) return [];
    return revlog
      .filter(r => r.cardId === currentCard.id)
      .sort((a, b) => b.reviewedAt - a.reviewedAt)
      .slice(0, 10);
  }, [revlog, currentCard]);

  const title = filteredConfig ? filteredConfig.title : deck?.name || 'Decks';

  if (!currentCard || !currentNote || !currentNoteType) {
    return (
      <div className="max-w-xl mx-auto bg-zinc-950 border border-zinc-900 rounded-3xl p-10 text-center space-y-5 mt-8">
        <CheckCircle2 className="w-12 h-12 text-emerald-400 mx-auto" />
        <h2 className="text-2xl font-bold text-white">Sesi Selesai!</h2>
        <p className="text-sm text-zinc-400">
          {reviewedCount > 0
            ? `Anda menyelesaikan ${reviewedCount} kartu di "${title}".`
            : `Tidak ada kartu yang cocok / jatuh tempo di "${title}".`}
        </p>
        <div className="flex justify-center gap-3 pt-2">
          {undoStack.length > 0 && (
            <button
              onClick={handleUndo}
              className="inline-flex items-center space-x-1.5 px-4 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-semibold text-zinc-200"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Undo Terakhir</span>
            </button>
          )}
          <button
            onClick={onClose}
            className="inline-flex items-center space-x-1.5 px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Kembali ke Decks</span>
          </button>
        </div>
      </div>
    );
  }

  const kind = currentNoteType.kind;
  const f = currentNote.fields || {};
  const isReversed = kind === 'basic_reversed' && currentCard.templateOrd === 1;
  const activeFlag = FLAG_META[currentCard.flags || 0];
  const retrievability = preset ? Math.round(getCardRetrievability(currentCard, preset) * 100) : 100;

  return (
    <div className="max-w-3xl mx-auto space-y-4">
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 bg-zinc-900 border border-emerald-700/60 text-emerald-200 text-xs font-semibold px-4 py-2.5 rounded-xl shadow-2xl">
          {toast}
        </div>
      )}

      {/* Top Bar */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <button
          onClick={onClose}
          className="inline-flex items-center space-x-1.5 text-xs font-semibold text-zinc-400 hover:text-white transition"
        >
          <ArrowLeft className="w-4 h-4" />
          <span className="truncate max-w-[200px]">{title}</span>
          {filteredConfig?.previewOnly && (
            <span className="px-1.5 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-800 text-[10px] font-mono">
              Preview
            </span>
          )}
        </button>

        <div className="flex items-center space-x-3 font-mono text-xs font-bold">
          <span className={counts.newCount > 0 ? 'text-blue-400 underline' : 'text-zinc-600'}>
            {counts.newCount}
          </span>
          <span className={counts.learnCount > 0 ? 'text-rose-400 underline' : 'text-zinc-600'}>
            {counts.learnCount}
          </span>
          <span className={counts.dueCount > 0 ? 'text-emerald-400 underline' : 'text-zinc-600'}>
            {counts.dueCount}
          </span>
        </div>

        <div className="flex items-center space-x-1 relative">
          <button
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            className="p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-white disabled:opacity-30 transition"
            title="Undo (Ctrl+Z)"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setShowFlagMenu(v => !v)}
            className={`p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 transition ${activeFlag.color}`}
            title="Flag (Ctrl+1..7)"
          >
            <Flag className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={openQuickEdit}
            className="p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-white transition"
            title="Edit Note (E)"
          >
            <Edit3 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setShowInfoModal(true)}
            className="p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-cyan-300 transition"
            title="Card Info (I)"
          >
            <Info className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={handleBuryCard}
            className="p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-blue-300 transition"
            title="Bury Card (@) | Bury Note (-)"
          >
            <EyeOff className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={handleSuspend}
            className="p-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-amber-400 transition"
            title="Suspend Card (!)"
          >
            <Ban className="w-3.5 h-3.5" />
          </button>

          {showFlagMenu && (
            <div className="absolute right-0 top-11 z-30 bg-zinc-950 border border-zinc-800 rounded-xl p-2 shadow-2xl grid grid-cols-2 gap-1 min-w-[190px]">
              {([0, 1, 2, 3, 4, 5, 6, 7] as CardFlag[]).map(fl => (
                <button
                  key={fl}
                  onClick={() => handleSetFlag(fl)}
                  className="flex items-center space-x-2 px-2.5 py-1.5 rounded-lg hover:bg-zinc-900 text-xs text-zinc-200 text-left"
                >
                  <span className={`w-2.5 h-2.5 rounded-full ${FLAG_META[fl].dot}`} />
                  <span>{FLAG_META[fl].label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Card Surface */}
      <div className="relative bg-zinc-950 border border-zinc-800/90 rounded-3xl p-6 sm:p-10 min-h-[360px] flex flex-col justify-center items-center text-center shadow-2xl space-y-6">
        {currentCard.flags > 0 && (
          <div
            className={`absolute top-4 right-5 inline-flex items-center space-x-1 text-[10px] font-mono font-bold ${activeFlag.color}`}
          >
            <Flag className="w-3 h-3 fill-current" />
            <span>{activeFlag.label}</span>
          </div>
        )}

        <div className="text-[11px] font-mono uppercase tracking-widest text-zinc-500">
          {currentNoteType.name}
          {currentCard.reps > 0 &&
            ` · S ${currentCard.stability.toFixed(1)}d · D ${currentCard.difficulty.toFixed(1)} · R ${retrievability}%`}
        </div>

        {/* FRONT */}
        {kind === 'image_occlusion' ? (
          <ImageOcclusionRenderer
            note={currentNote}
            activeOrd={currentCard.templateOrd}
            reveal={showAnswer}
          />
        ) : kind === 'cloze' ? (
          <div className="text-xl sm:text-2xl text-zinc-100 leading-relaxed max-w-2xl">
            {renderClozeParts(f.Text || '', currentCard.templateOrd + 1, showAnswer).map((part, i) => {
              if (part.type === 'blank') {
                return (
                  <span
                    key={i}
                    className="inline-block px-2 py-0.5 mx-0.5 rounded-md bg-cyan-950/70 text-cyan-300 border border-cyan-700/60 font-bold"
                  >
                    {part.content}
                  </span>
                );
              }
              if (part.type === 'answer') {
                return (
                  <span
                    key={i}
                    className="inline-block px-2 py-0.5 mx-0.5 rounded-md bg-emerald-950/70 text-emerald-300 border border-emerald-600/60 font-bold"
                  >
                    {part.content}
                  </span>
                );
              }
              return <RichContent key={i} text={part.content} className="inline" />;
            })}
          </div>
        ) : kind === 'japanese_vocab' || kind === 'japanese_bunpou' ? (
          <div className="space-y-3">
            <div className="text-4xl sm:text-5xl font-bold text-white tracking-wide">
              {f.Word || f.Pattern}
            </div>
            {showAnswer && (
              <div className="flex items-center justify-center space-x-2 text-lg text-emerald-400 font-medium">
                <span>{f.Reading}</span>
                <button
                  onClick={() => speakJapanese(f.Reading || f.Word || f.Pattern || '')}
                  className="p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300"
                  title="Putar audio (R)"
                >
                  <Volume2 className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        ) : (
          <RichContent
            text={isReversed ? f.Back || '' : f.Front || Object.values(f)[0] || ''}
            className="text-xl sm:text-2xl font-medium text-white max-w-2xl"
          />
        )}

        {/* BACK */}
        {showAnswer && (
          <div className="w-full max-w-2xl pt-6 border-t border-zinc-800 space-y-4">
            {kind === 'cloze' || kind === 'image_occlusion' ? null : kind === 'japanese_vocab' ||
              kind === 'japanese_bunpou' ? (
              <div className="space-y-3">
                <div className="text-xl font-semibold text-zinc-100">{f.MeaningId}</div>
                {f.MeaningEn && <div className="text-sm text-zinc-400">{f.MeaningEn}</div>}
                {(f.BreakdownId || f.ExplanationId) && (
                  <div className="bg-zinc-900/70 border-l-2 border-emerald-500 rounded-xl p-4 text-left text-sm text-zinc-300 whitespace-pre-line">
                    {f.BreakdownId || f.ExplanationId}
                  </div>
                )}
              </div>
            ) : (
              <RichContent
                text={isReversed ? f.Front || '' : f.Back || Object.values(f)[1] || ''}
                className="text-lg sm:text-xl text-emerald-300"
              />
            )}

            {f.Extra && (
              <div className="bg-zinc-900/70 border-l-2 border-cyan-500 rounded-xl p-4 text-left text-xs sm:text-sm text-zinc-300">
                <RichContent text={f.Extra} />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Answer Buttons */}
      {!showAnswer ? (
        <button
          onClick={() => setShowAnswer(true)}
          className="w-full py-4 rounded-2xl bg-zinc-100 hover:bg-white text-black font-bold text-sm transition shadow-lg"
        >
          Tampilkan Jawaban <span className="opacity-50 font-mono ml-1">[Space]</span>
        </button>
      ) : (
        <div className="grid grid-cols-4 gap-2.5">
          {(
            [
              {
                rating: 1 as RevlogRating,
                label: 'Again',
                sub: '1',
                cls: 'bg-rose-950/60 hover:bg-rose-900/70 border-rose-700/60 text-rose-300',
              },
              {
                rating: 2 as RevlogRating,
                label: 'Hard',
                sub: '2',
                cls: 'bg-amber-950/60 hover:bg-amber-900/70 border-amber-700/60 text-amber-300',
              },
              {
                rating: 3 as RevlogRating,
                label: 'Good',
                sub: '3',
                cls: 'bg-emerald-950/60 hover:bg-emerald-900/70 border-emerald-700/60 text-emerald-300',
              },
              {
                rating: 4 as RevlogRating,
                label: 'Easy',
                sub: '4',
                cls: 'bg-blue-950/60 hover:bg-blue-900/70 border-blue-700/60 text-blue-300',
              },
            ] as const
          ).map(btn => (
            <button
              key={btn.rating}
              onClick={() => handleRate(btn.rating)}
              className={`border rounded-2xl py-3.5 px-2 flex flex-col items-center justify-center transition ${btn.cls}`}
            >
              <span className="text-[11px] font-mono opacity-80">
                {intervals?.[btn.rating] || '-'}
              </span>
              <span className="text-sm font-bold mt-0.5">{btn.label}</span>
              <span className="text-[10px] font-mono opacity-50 mt-0.5">[{btn.sub}]</span>
            </button>
          ))}
        </div>
      )}

      {/* Shortcut Legend */}
      <div className="text-center text-[10px] font-mono text-zinc-600 flex flex-wrap justify-center gap-x-3 gap-y-1">
        <span>Space: Jawab</span>
        <span>1-4: Nilai</span>
        <span>Ctrl+Z: Undo</span>
        <span>Ctrl+1..7: Flag</span>
        <span>E: Edit</span>
        <span>I: Info</span>
        <span>@: Bury Card</span>
        <span>-: Bury Note</span>
        <span>!: Suspend</span>
      </div>

      {/* Quick Edit Modal */}
      {showEditModal && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={saveQuickEdit}
            className="w-full max-w-lg bg-zinc-950 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto custom-scrollbar"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white">Edit Note (In-Place)</h3>
              <button
                type="button"
                onClick={() => setShowEditModal(false)}
                className="text-zinc-500 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {currentNoteType.fields.map(fieldName => (
              <div key={fieldName} className="space-y-1">
                <label className="text-xs text-zinc-400">{fieldName}</label>
                <textarea
                  rows={fieldName === 'Extra' || fieldName === 'Text' ? 3 : 2}
                  value={editFields[fieldName] || ''}
                  onChange={e =>
                    setEditFields(prev => ({ ...prev, [fieldName]: e.target.value }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
                />
              </div>
            ))}
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Tags</label>
              <input
                type="text"
                value={editTags}
                onChange={e => setEditTags(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div className="flex justify-end space-x-2 pt-2">
              <button
                type="button"
                onClick={() => setShowEditModal(false)}
                className="px-4 py-2 rounded-xl text-xs text-zinc-400 hover:text-white"
              >
                Batal
              </button>
              <button
                type="submit"
                className="px-5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs"
              >
                Simpan
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Card Info Modal */}
      {showInfoModal && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-zinc-950 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto custom-scrollbar">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white">Informasi Kartu (FSRS-5)</h3>
              <button
                onClick={() => setShowInfoModal(false)}
                className="text-zinc-500 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <div className="bg-zinc-900/60 p-3 rounded-xl">
                <span className="text-zinc-500 block font-mono text-[10px]">Deck</span>
                <span className="text-zinc-200 font-semibold">
                  {decksMap.get(currentCard.deckId)?.name || '-'}
                </span>
              </div>
              <div className="bg-zinc-900/60 p-3 rounded-xl">
                <span className="text-zinc-500 block font-mono text-[10px]">State / Queue</span>
                <span className="text-zinc-200 font-semibold">
                  {currentCard.state} ({currentCard.queue})
                </span>
              </div>
              <div className="bg-zinc-900/60 p-3 rounded-xl">
                <span className="text-zinc-500 block font-mono text-[10px]">Stability (S)</span>
                <span className="text-emerald-400 font-mono font-bold">
                  {currentCard.stability.toFixed(2)} hari
                </span>
              </div>
              <div className="bg-zinc-900/60 p-3 rounded-xl">
                <span className="text-zinc-500 block font-mono text-[10px]">Difficulty (D)</span>
                <span className="text-amber-400 font-mono font-bold">
                  {currentCard.difficulty.toFixed(2)} / 10
                </span>
              </div>
              <div className="bg-zinc-900/60 p-3 rounded-xl">
                <span className="text-zinc-500 block font-mono text-[10px]">Retrievability (R)</span>
                <span className="text-cyan-400 font-mono font-bold">{retrievability}%</span>
              </div>
              <div className="bg-zinc-900/60 p-3 rounded-xl">
                <span className="text-zinc-500 block font-mono text-[10px]">Reps / Lapses</span>
                <span className="text-zinc-200 font-mono font-bold">
                  {currentCard.reps} / {currentCard.lapses}
                </span>
              </div>
              <div className="bg-zinc-900/60 p-3 rounded-xl">
                <span className="text-zinc-500 block font-mono text-[10px]">Interval</span>
                <span className="text-zinc-200 font-mono">
                  {currentCard.interval.toFixed(1)} hari
                </span>
              </div>
              <div className="bg-zinc-900/60 p-3 rounded-xl">
                <span className="text-zinc-500 block font-mono text-[10px]">Jatuh Tempo</span>
                <span className="text-zinc-200 font-mono">
                  {new Date(currentCard.due).toLocaleString('id-ID')}
                </span>
              </div>
            </div>
            <div className="text-[10px] font-mono text-zinc-500 break-all">
              Card ID: {currentCard.id} · Note ID: {currentNote.id}
            </div>
            <div className="space-y-2">
              <h4 className="text-xs font-bold text-zinc-300">Riwayat Review Terakhir (maks 10)</h4>
              {cardHistory.length === 0 ? (
                <p className="text-xs text-zinc-500">Belum pernah di-review.</p>
              ) : (
                <div className="space-y-1 text-[11px] font-mono">
                  {cardHistory.map(r => (
                    <div
                      key={r.id}
                      className="flex items-center justify-between bg-zinc-900/50 px-3 py-1.5 rounded-lg"
                    >
                      <span className="text-zinc-400">
                        {new Date(r.reviewedAt).toLocaleString('id-ID', {
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      <span
                        className={
                          r.rating === 1
                            ? 'text-rose-400'
                            : r.rating === 2
                            ? 'text-amber-400'
                            : r.rating === 3
                            ? 'text-emerald-400'
                            : 'text-blue-400'
                        }
                      >
                        {['', 'Again', 'Hard', 'Good', 'Easy'][r.rating]}
                      </span>
                      <span className="text-zinc-300">{r.intervalAfter.toFixed(1)}d</span>
                      <span className="text-zinc-500">{(r.durationMs / 1000).toFixed(1)}s</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
