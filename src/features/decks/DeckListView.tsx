import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Edit3,
  Filter,
  FolderPlus,
  Layers,
  Play,
  Plus,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { ankiDb } from '../../db/database';
import {
  createDeck,
  createNoteWithCards,
  softDeleteDeckCascade,
  suspendDuplicatesInDeck,
  updateDeck,
} from '../../db/repository';
import { pushDeckToAnkiDesktop } from '../../engine/ankiConnect';
import { downloadApkgBlob, exportToApkg, importFromApkg } from '../../engine/apkg';
import { getDeckCounts } from '../../engine/scheduler';
import type { FilteredStudyConfig } from '../review/AnkiReviewer';
import type { Card, Deck, DeckPreset, Note, NoteType, RevlogEntry } from '../../types/anki';

interface DeckListViewProps {
  decks: Deck[];
  cards: Card[];
  notes: Note[];
  noteTypes: NoteType[];
  presets: DeckPreset[];
  revlog: RevlogEntry[];
  onStartStudy: (deckId: string) => void;
  onStartFilteredStudy: (config: FilteredStudyConfig) => void;
}

interface TreeRow {
  deck: Deck;
  depth: number;
  label: string;
  hasChildren: boolean;
  isHiddenByParent: boolean;
}

export default function DeckListView({
  decks,
  cards,
  notes,
  noteTypes,
  presets,
  revlog,
  onStartStudy,
  onStartFilteredStudy,
}: DeckListViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [includeSchedExport, setIncludeSchedExport] = useState(true);
  const [isBusy, setIsBusy] = useState(false);

  const [showCustomStudyModal, setShowCustomStudyModal] = useState(false);
  const [customTitle, setCustomTitle] = useState('Custom Study Session');
  const [customQuery, setCustomQuery] = useState('is:due');
  const [customLimit, setCustomLimit] = useState(40);
  const [customOrder, setCustomOrder] = useState<FilteredStudyConfig['order']>('lapsesDescending');
  const [customPreviewOnly, setCustomPreviewOnly] = useState(false);

  const [showNewDeckModal, setShowNewDeckModal] = useState(false);
  const [newDeckName, setNewDeckName] = useState('');
  const [newDeckDesc, setNewDeckDesc] = useState('');

  const [editingDeck, setEditingDeck] = useState<Deck | null>(null);
  const [editDeckName, setEditDeckName] = useState('');
  const [editDeckDesc, setEditDeckDesc] = useState('');
  const [editDeckPresetId, setEditDeckPresetId] = useState('preset-default');

  const [showAddNoteModal, setShowAddNoteModal] = useState(false);
  const [noteDeckId, setNoteDeckId] = useState('');
  const [noteTypeId, setNoteTypeId] = useState('nt-basic');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [tagsInput, setTagsInput] = useState('');

  const [notice, setNotice] = useState<string | null>(null);

  const activeDecks = useMemo(
    () => decks.filter(d => !d.deletedAt).sort((a, b) => a.name.localeCompare(b.name)),
    [decks]
  );

  const countsByDeck = useMemo(() => getDeckCounts(activeDecks, cards), [activeDecks, cards]);

  const rows: TreeRow[] = useMemo(() => {
    const collapsedNames = new Set(activeDecks.filter(d => d.collapsed).map(d => d.name));
    return activeDecks.map(deck => {
      const parts = deck.name.split('::');
      const depth = parts.length - 1;
      const label = parts[parts.length - 1];
      const prefix = `${deck.name}::`;
      const hasChildren = activeDecks.some(other => other.name.startsWith(prefix));
      let isHiddenByParent = false;
      for (let i = 1; i < parts.length; i++) {
        const ancestor = parts.slice(0, i).join('::');
        if (collapsedNames.has(ancestor)) {
          isHiddenByParent = true;
          break;
        }
      }
      return { deck, depth, label, hasChildren, isHiddenByParent };
    });
  }, [activeDecks]);

  const showToast = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4000);
  };

  const handleImportApkgFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      setIsBusy(true);
      showToast(`Mengimpor "${file.name}"...`);
      const buf = await file.arrayBuffer();
      const res = await importFromApkg(buf, { includeScheduling: true });
      showToast(
        `Impor .apkg selesai: ${res.decksCount} deck, ${res.notesCount} note, ${res.cardsCount} kartu, ${res.mediaCount} media.`
      );
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal mengimpor file .apkg');
    } finally {
      setIsBusy(false);
    }
  };

  const handleExportCollectionApkg = async () => {
    try {
      setIsBusy(true);
      const mediaBlobs = await ankiDb.mediaBlobs.toArray();
      const bytes = await exportToApkg({
        decks: activeDecks,
        notes,
        cards,
        noteTypes,
        revlog,
        mediaBlobs,
        includeScheduling: includeSchedExport,
      });
      downloadApkgBlob(bytes, 'anki-shinkansen-collection.apkg');
      showToast('Seluruh koleksi diekspor ke .apkg.');
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal mengekspor .apkg');
    } finally {
      setIsBusy(false);
    }
  };

  const handleExportSingleDeck = async (deck: Deck) => {
    try {
      setIsBusy(true);
      const prefix = `${deck.name}::`;
      const matchingDecks = activeDecks.filter(d => d.id === deck.id || d.name.startsWith(prefix));
      const matchingDeckIds = new Set(matchingDecks.map(d => d.id));
      const matchingCards = cards.filter(c => !c.deletedAt && matchingDeckIds.has(c.deckId));
      const matchingNoteIds = new Set(matchingCards.map(c => c.noteId));
      const matchingNotes = notes.filter(n => !n.deletedAt && matchingNoteIds.has(n.id));
      const matchingNtIds = new Set(matchingNotes.map(n => n.noteTypeId));
      const matchingCardIds = new Set(matchingCards.map(c => c.id));
      const mediaRefs = new Set(matchingNotes.flatMap(n => n.mediaRefs || []));
      const mediaBlobs =
        mediaRefs.size > 0
          ? (await ankiDb.mediaBlobs.toArray()).filter(m => mediaRefs.has(m.hash))
          : [];

      const bytes = await exportToApkg({
        decks: matchingDecks,
        notes: matchingNotes,
        cards: matchingCards,
        noteTypes: noteTypes.filter(nt => matchingNtIds.has(nt.id)),
        revlog: revlog.filter(r => matchingCardIds.has(r.cardId)),
        mediaBlobs,
        includeScheduling: includeSchedExport,
      });
      const safeName = deck.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
      downloadApkgBlob(bytes, `${safeName}.apkg`);
      showToast(`Deck "${deck.name}" diekspor ke .apkg.`);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal mengekspor deck.');
    } finally {
      setIsBusy(false);
    }
  };

  const handlePushToAnkiDesktop = async (deck: Deck) => {
    try {
      setIsBusy(true);
      const deckCardNoteIds = new Set(
        cards.filter(c => !c.deletedAt && c.deckId === deck.id).map(c => c.noteId)
      );
      const deckNotes = notes.filter(n => !n.deletedAt && deckCardNoteIds.has(n.id));
      const res = await pushDeckToAnkiDesktop({ deck, notes: deckNotes, noteTypes });
      showToast(
        `Anki Desktop: ${res.added} note ditambah, ${res.skippedDuplicates} duplikat dilewati${res.synced ? ', & tersinkron ke AnkiWeb.' : '.'}`
      );
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Gagal mengirim ke Anki Desktop.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleStartCustomStudySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setShowCustomStudyModal(false);
    onStartFilteredStudy({
      title: customTitle.trim() || 'Custom Study',
      query: customQuery.trim(),
      limit: Math.max(1, customLimit || 40),
      order: customOrder,
      previewOnly: customPreviewOnly,
    });
  };

  const handleCreateDeck = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDeckName.trim()) return;
    await createDeck({ name: newDeckName, description: newDeckDesc });
    setNewDeckName('');
    setNewDeckDesc('');
    setShowNewDeckModal(false);
    showToast('Deck berhasil dibuat.');
  };

  const handleOpenEditDeck = (deck: Deck) => {
    setEditingDeck(deck);
    setEditDeckName(deck.name);
    setEditDeckDesc(deck.description);
    setEditDeckPresetId(deck.presetId || 'preset-default');
  };

  const handleSaveDeckEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDeck || !editDeckName.trim()) return;
    await updateDeck(editingDeck.id, {
      name: editDeckName.trim(),
      description: editDeckDesc.trim(),
      presetId: editDeckPresetId,
    });
    setEditingDeck(null);
    showToast('Deck diperbarui.');
  };

  const handleDeleteDeck = async (deck: Deck) => {
    const dc = countsByDeck[deck.id]?.totalCount || 0;
    if (
      !confirm(
        `Hapus deck "${deck.name}" beserta subdeck dan ${dc} kartu di dalamnya? (Aksi ini akan disinkronkan via tombstone.)`
      )
    ) {
      return;
    }
    await softDeleteDeckCascade(deck.id);
    showToast(`Deck "${deck.name}" dihapus.`);
  };

  const handleDedup = async (deck: Deck) => {
    const res = await suspendDuplicatesInDeck(deck.id);
    if (res.suspendedCount === 0) {
      showToast(`Tidak ada duplikat aktif di "${deck.name}".`);
    } else {
      showToast(
        `${res.suspendedCount} kartu duplikat di-suspend (tag dup_suspended). Riwayat belajar tetap aman.`
      );
    }
  };

  const openAddNote = (deckId?: string) => {
    setNoteDeckId(deckId || activeDecks[0]?.id || '');
    setNoteTypeId('nt-basic');
    setFields({});
    setTagsInput('');
    setShowAddNoteModal(true);
  };

  const selectedNoteType = useMemo(
    () => noteTypes.find(nt => nt.id === noteTypeId) || noteTypes[0],
    [noteTypes, noteTypeId]
  );

  const handleInsertCloze = () => {
    const currentText = fields.Text || '';
    const existingNums = Array.from(currentText.matchAll(/\{\{c(\d+)::/g)).map(m =>
      parseInt(m[1], 10)
    );
    const nextNum = existingNums.length > 0 ? Math.max(...existingNums) + 1 : 1;
    setFields(prev => ({
      ...prev,
      Text: `${prev.Text || ''}${prev.Text ? ' ' : ''}{{c${nextNum}::jawaban}}`,
    }));
  };

  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteDeckId || !selectedNoteType) return;
    const primaryField = selectedNoteType.fields[0];
    if (!fields[primaryField]?.trim()) {
      alert(`Field "${primaryField}" tidak boleh kosong.`);
      return;
    }
    const tags = tagsInput
      .split(/[,\s]+/)
      .map(t => t.trim())
      .filter(Boolean);
    const created = await createNoteWithCards({
      deckId: noteDeckId,
      noteTypeId: selectedNoteType.id,
      fields,
      tags,
      sourceMeta: { sourceType: 'manual' },
    });
    setFields({});
    setTagsInput('');
    setShowAddNoteModal(false);
    showToast(`Note ditambahkan (${created.cards.length} kartu dibuat).`);
  };

  const totalDueSummary = useMemo(() => {
    // Only sum top-level decks to avoid double-counting rolled-up children
    const top = activeDecks.filter(d => !d.name.includes('::'));
    return top.reduce(
      (acc, d) => {
        const c = countsByDeck[d.id];
        if (!c) return acc;
        acc.newCount += c.newCount;
        acc.learnCount += c.learnCount;
        acc.dueCount += c.dueCount;
        return acc;
      },
      { newCount: 0, learnCount: 0, dueCount: 0 }
    );
  }, [activeDecks, countsByDeck]);

  return (
    <div className="space-y-6">
      {notice && (
        <div className="fixed bottom-5 right-5 z-50 bg-emerald-500 text-black text-xs font-bold px-4 py-2.5 rounded-xl shadow-2xl">
          {notice}
        </div>
      )}

      {/* Header & Summary */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-white tracking-tight">Daftar Deck</h2>
          <p className="text-xs text-zinc-400 mt-1">
            Mendukung subdeck bertingkat (<code className="text-zinc-300">Induk::Subdeck</code>) dengan scheduler FSRS-5.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".apkg"
            onChange={handleImportApkgFile}
            className="hidden"
          />
          <button
            onClick={() => openAddNote()}
            disabled={activeDecks.length === 0 || isBusy}
            className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs transition disabled:opacity-40"
          >
            <Plus className="w-4 h-4" />
            <span>Tambah Kartu</span>
          </button>
          <button
            onClick={() => setShowNewDeckModal(true)}
            className="inline-flex items-center space-x-1.5 px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700 font-semibold text-xs transition"
          >
            <FolderPlus className="w-4 h-4 text-cyan-400" />
            <span>Deck Baru</span>
          </button>
          <button
            onClick={() => setShowCustomStudyModal(true)}
            className="inline-flex items-center space-x-1.5 px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700 font-semibold text-xs transition"
          >
            <Filter className="w-3.5 h-3.5 text-amber-400" />
            <span>Custom Study</span>
          </button>
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={isBusy}
            className="inline-flex items-center space-x-1.5 px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700 font-semibold text-xs transition disabled:opacity-40"
          >
            <Upload className="w-3.5 h-3.5 text-emerald-400" />
            <span>Import .apkg</span>
          </button>
          <button
            onClick={handleExportCollectionApkg}
            disabled={activeDecks.length === 0 || isBusy}
            className="inline-flex items-center space-x-1.5 px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700 font-semibold text-xs transition disabled:opacity-40"
            title="Export seluruh koleksi ke file .apkg kompatibel Anki Desktop & AnkiDroid"
          >
            <Download className="w-3.5 h-3.5 text-violet-400" />
            <span>Export .apkg</span>
          </button>
        </div>
      </div>

      {/* Global Anki Queue Counters */}
      <div className="grid grid-cols-3 gap-3">
        <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4">
          <span className="text-[11px] font-mono uppercase tracking-wider text-zinc-500">Baru (New)</span>
          <p className="text-2xl font-bold font-mono text-blue-400 mt-1">{totalDueSummary.newCount}</p>
        </div>
        <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4">
          <span className="text-[11px] font-mono uppercase tracking-wider text-zinc-500">Belajar (Learn)</span>
          <p className="text-2xl font-bold font-mono text-rose-400 mt-1">{totalDueSummary.learnCount}</p>
        </div>
        <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4">
          <span className="text-[11px] font-mono uppercase tracking-wider text-zinc-500">Jatuh Tempo (Due)</span>
          <p className="text-2xl font-bold font-mono text-emerald-400 mt-1">{totalDueSummary.dueCount}</p>
        </div>
      </div>

      {/* Hierarchical Deck Table */}
      <div className="bg-zinc-950 border border-zinc-900 rounded-2xl overflow-hidden shadow-xl">
        <div className="grid grid-cols-[1fr_auto_auto] gap-6 px-5 py-3 border-b border-zinc-900 text-[11px] font-mono uppercase tracking-wider text-zinc-500">
          <span>Deck</span>
          <div className="flex items-center space-x-4 text-right min-w-[132px] justify-end">
            <span className="text-blue-400 w-9">New</span>
            <span className="text-rose-400 w-9">Lrn</span>
            <span className="text-emerald-400 w-9">Due</span>
          </div>
          <span className="w-[232px] text-right hidden sm:block">Aksi</span>
        </div>

        {activeDecks.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <Layers className="w-8 h-8 text-zinc-600 mx-auto" />
            <p className="text-sm text-zinc-400">Belum ada deck. Buat deck pertama Anda untuk mulai belajar.</p>
          </div>
        ) : (
          <div className="divide-y divide-zinc-900/80">
            {rows
              .filter(r => !r.isHiddenByParent)
              .map(({ deck, depth, label, hasChildren }) => {
                const c = countsByDeck[deck.id] || {
                  newCount: 0,
                  learnCount: 0,
                  dueCount: 0,
                  totalCount: 0,
                  suspendedCount: 0,
                };
                const hasDue = c.newCount + c.learnCount + c.dueCount > 0;
                return (
                  <div
                    key={deck.id}
                    className="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-6 px-5 py-3.5 items-center hover:bg-zinc-900/40 transition"
                  >
                    <div className="flex items-center space-x-2 min-w-0" style={{ paddingLeft: `${depth * 20}px` }}>
                      {hasChildren ? (
                        <button
                          onClick={() => updateDeck(deck.id, { collapsed: !deck.collapsed })}
                          className="p-0.5 text-zinc-500 hover:text-white rounded"
                          title={deck.collapsed ? 'Bentangkan subdeck' : 'Lipat subdeck'}
                        >
                          {deck.collapsed ? (
                            <ChevronRight className="w-4 h-4" />
                          ) : (
                            <ChevronDown className="w-4 h-4" />
                          )}
                        </button>
                      ) : (
                        <span className="w-5 shrink-0" />
                      )}
                      <button
                        onClick={() => onStartStudy(deck.id)}
                        className="text-left min-w-0 group"
                      >
                        <div className="font-semibold text-sm text-zinc-100 group-hover:text-emerald-400 transition truncate">
                          {label}
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate">
                          {c.totalCount} kartu total
                          {c.suspendedCount > 0 ? ` · ${c.suspendedCount} suspended` : ''}
                        </div>
                      </button>
                    </div>

                    <div className="flex items-center space-x-4 text-right font-mono text-sm font-bold min-w-[132px] justify-end">
                      <span className={`w-9 ${c.newCount > 0 ? 'text-blue-400' : 'text-zinc-700'}`}>
                        {c.newCount}
                      </span>
                      <span className={`w-9 ${c.learnCount > 0 ? 'text-rose-400' : 'text-zinc-700'}`}>
                        {c.learnCount}
                      </span>
                      <span className={`w-9 ${c.dueCount > 0 ? 'text-emerald-400' : 'text-zinc-700'}`}>
                        {c.dueCount}
                      </span>
                    </div>

                    <div className="flex items-center justify-end space-x-1 w-full sm:w-[232px]">
                      <button
                        onClick={() => onStartStudy(deck.id)}
                        className={`inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition ${
                          hasDue
                            ? 'bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-700/50'
                            : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-400 border border-zinc-800'
                        }`}
                        title="Mulai belajar deck ini"
                      >
                        <Play className="w-3 h-3 fill-current" />
                        <span>Study</span>
                      </button>
                      <button
                        onClick={() => handleExportSingleDeck(deck)}
                        disabled={isBusy}
                        className="p-1.5 text-zinc-500 hover:text-violet-400 hover:bg-zinc-800 rounded-lg transition disabled:opacity-40"
                        title="Export deck ke .apkg"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handlePushToAnkiDesktop(deck)}
                        disabled={isBusy}
                        className="p-1.5 text-zinc-500 hover:text-cyan-400 hover:bg-zinc-800 rounded-lg transition disabled:opacity-40"
                        title="Push ke Anki Desktop (AnkiConnect)"
                      >
                        <Send className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleDedup(deck)}
                        className="p-1.5 text-zinc-500 hover:text-amber-400 hover:bg-zinc-800 rounded-lg transition"
                        title="Suspend duplikat (SRS-safe Smart Priority)"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleOpenEditDeck(deck)}
                        className="p-1.5 text-zinc-500 hover:text-white hover:bg-zinc-800 rounded-lg transition"
                        title="Ubah nama / deskripsi / preset"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleDeleteDeck(deck)}
                        className="p-1.5 text-zinc-500 hover:text-rose-400 hover:bg-zinc-800 rounded-lg transition"
                        title="Hapus deck"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </div>

      {/* Modal: Custom Study / Filtered Deck */}
      {showCustomStudyModal && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleStartCustomStudySubmit}
            className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white">Custom Study (Filtered Deck)</h3>
              <button
                type="button"
                onClick={() => setShowCustomStudyModal(false)}
                className="text-zinc-500 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: 'Due', title: 'Cram Due', q: 'is:due' },
                { label: 'Leech', title: 'Perbaiki Leeches', q: 'is:leech' },
                { label: 'Lapses ≥ 3', title: 'Kartu Sering Lupa', q: 'prop:lapses>=3' },
                { label: 'Kartu Baru', title: 'Preview Kartu Baru', q: 'is:new' },
              ].map(preset => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => {
                    setCustomTitle(preset.title);
                    setCustomQuery(preset.q);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-[11px] text-zinc-200"
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Judul Sesi</label>
              <input
                type="text"
                value={customTitle}
                onChange={e => setCustomTitle(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Filter Query Anki</label>
              <input
                type="text"
                value={customQuery}
                onChange={e => setCustomQuery(e.target.value)}
                placeholder='Contoh: tag:uas -is:suspended'
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm font-mono text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-zinc-400">Batas Kartu</label>
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={customLimit}
                  onChange={e => setCustomLimit(parseInt(e.target.value, 10) || 40)}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm font-mono text-white outline-none focus:border-emerald-500"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-zinc-400">Urutan</label>
                <select
                  value={customOrder}
                  onChange={e => setCustomOrder(e.target.value as FilteredStudyConfig['order'])}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white outline-none focus:border-emerald-500"
                >
                  <option value="lapsesDescending">Lapses Tertinggi</option>
                  <option value="retrievabilityDescending">Retrievability Tertinggi</option>
                  <option value="due">Paling Lama Due</option>
                  <option value="random">Acak</option>
                </select>
              </div>
            </div>
            <label className="flex items-center space-x-2 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={customPreviewOnly}
                onChange={e => setCustomPreviewOnly(e.target.checked)}
                className="accent-emerald-500"
              />
              <span>Mode Preview (tidak mengubah jadwal FSRS)</span>
            </label>
            <label className="flex items-center space-x-2 text-xs text-zinc-500 border-t border-zinc-900 pt-3">
              <input
                type="checkbox"
                checked={includeSchedExport}
                onChange={e => setIncludeSchedExport(e.target.checked)}
                className="accent-emerald-500"
              />
              <span>Sertakan jadwal SRS &amp; revlog saat Export .apkg</span>
            </label>
            <div className="flex justify-end space-x-2 pt-1">
              <button
                type="button"
                onClick={() => setShowCustomStudyModal(false)}
                className="px-4 py-2 rounded-xl text-xs text-zinc-400 hover:text-white"
              >
                Batal
              </button>
              <button
                type="submit"
                className="px-5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs"
              >
                Mulai Belajar
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Create Deck */}
      {showNewDeckModal && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateDeck}
            className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white">Buat Deck Baru</h3>
              <button type="button" onClick={() => setShowNewDeckModal(false)} className="text-zinc-500 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Nama Deck (gunakan :: untuk subdeck)</label>
              <input
                type="text"
                required
                value={newDeckName}
                onChange={e => setNewDeckName(e.target.value)}
                placeholder="Contoh: Biologi::Anatomi::Jantung"
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Deskripsi (opsional)</label>
              <textarea
                rows={2}
                value={newDeckDesc}
                onChange={e => setNewDeckDesc(e.target.value)}
                placeholder="Catatan singkat isi deck..."
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div className="flex justify-end space-x-2 pt-2">
              <button type="button" onClick={() => setShowNewDeckModal(false)} className="px-4 py-2 rounded-xl text-xs text-zinc-400 hover:text-white">
                Batal
              </button>
              <button type="submit" className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs">
                Simpan Deck
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Edit Deck */}
      {editingDeck && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveDeckEdit}
            className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white">Edit Deck</h3>
              <button type="button" onClick={() => setEditingDeck(null)} className="text-zinc-500 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Nama Deck</label>
              <input
                type="text"
                required
                value={editDeckName}
                onChange={e => setEditDeckName(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Deskripsi</label>
              <textarea
                rows={2}
                value={editDeckDesc}
                onChange={e => setEditDeckDesc(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Preset Opsi</label>
              <select
                value={editDeckPresetId}
                onChange={e => setEditDeckPresetId(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              >
                {presets.filter(p => !p.deletedAt).map(p => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex justify-end space-x-2 pt-2">
              <button type="button" onClick={() => setEditingDeck(null)} className="px-4 py-2 rounded-xl text-xs text-zinc-400 hover:text-white">
                Batal
              </button>
              <button type="submit" className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs">
                Simpan
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Quick Add Note */}
      {showAddNoteModal && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateNote}
            className="w-full max-w-lg bg-zinc-950 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto custom-scrollbar"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-white">Tambah Note / Kartu Baru</h3>
              <button type="button" onClick={() => setShowAddNoteModal(false)} className="text-zinc-500 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-zinc-400">Target Deck</label>
                <select
                  value={noteDeckId}
                  onChange={e => setNoteDeckId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
                >
                  {activeDecks.map(d => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs text-zinc-400">Tipe Note</label>
                <select
                  value={noteTypeId}
                  onChange={e => {
                    setNoteTypeId(e.target.value);
                    setFields({});
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
                >
                  {noteTypes
                    .filter(nt => nt.kind !== 'image_occlusion')
                    .map(nt => (
                      <option key={nt.id} value={nt.id}>
                        {nt.name}
                      </option>
                    ))}
                </select>
              </div>
            </div>

            {selectedNoteType?.kind === 'cloze' && (
              <div className="flex items-center justify-between bg-emerald-950/30 border border-emerald-800/40 rounded-xl px-3 py-2 text-xs text-emerald-300">
                <span>Gunakan format <code>{'{{c1::jawaban::petunjuk}}'}</code></span>
                <button
                  type="button"
                  onClick={handleInsertCloze}
                  className="px-2.5 py-1 rounded-lg bg-emerald-500 text-black font-bold text-[11px]"
                >
                  + Cloze
                </button>
              </div>
            )}

            <div className="space-y-3">
              {(selectedNoteType?.fields || []).map(fieldName => (
                <div key={fieldName} className="space-y-1">
                  <label className="text-xs text-zinc-400">{fieldName}</label>
                  <textarea
                    rows={fieldName === 'Extra' || fieldName === 'Text' ? 3 : 2}
                    value={fields[fieldName] || ''}
                    onChange={e => setFields(prev => ({ ...prev, [fieldName]: e.target.value }))}
                    placeholder={`Isi ${fieldName}... (mendukung Markdown & $LaTeX$)`}
                    className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
                  />
                </div>
              ))}
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Tags (pisahkan dengan koma atau spasi)</label>
              <input
                type="text"
                value={tagsInput}
                onChange={e => setTagsInput(e.target.value)}
                placeholder="contoh: bab-1, uas, anatomi"
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              />
            </div>

            <div className="flex justify-end space-x-2 pt-2">
              <button type="button" onClick={() => setShowAddNoteModal(false)} className="px-4 py-2 rounded-xl text-xs text-zinc-400 hover:text-white">
                Batal
              </button>
              <button type="submit" className="px-5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs">
                Tambahkan
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
