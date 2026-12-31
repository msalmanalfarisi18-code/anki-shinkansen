import React, { useMemo, useState } from 'react';
import {
  Ban,
  Download,
  Flag,
  FolderInput,
  PlayCircle,
  RotateCcw,
  Save,
  Search,
  Tag,
  Trash2,
} from 'lucide-react';
import {
  bulkModifyNoteTags,
  bulkResetCardsToNew,
  bulkSoftDeleteNotes,
  bulkToggleSuspendCards,
  bulkUpdateCards,
  updateNoteAndSyncCards,
} from '../../db/repository';
import { downloadApkgBlob, exportToApkg } from '../../engine/apkg';
import { filterCardsByQuery } from '../../engine/queryParser';
import { FLAG_META } from '../review/AnkiReviewer';
import type { Card, CardFlag, Deck, Note, NoteType, RevlogEntry } from '../../types/anki';

interface AnkiBrowserViewProps {
  decks: Deck[];
  notes: Note[];
  cards: Card[];
  noteTypes: NoteType[];
  revlog: RevlogEntry[];
}

export default function AnkiBrowserView({
  decks,
  notes,
  cards,
  noteTypes,
  revlog,
}: AnkiBrowserViewProps) {
  const [query, setQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeCardId, setActiveCardId] = useState<string | null>(null);
  const [editFields, setEditFields] = useState<Record<string, string>>({});
  const [editTags, setEditTags] = useState('');
  const [moveTargetDeckId, setMoveTargetDeckId] = useState('');
  const [bulkTagInput, setBulkTagInput] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const decksMap = useMemo(() => new Map(decks.map(d => [d.id, d])), [decks]);
  const notesMap = useMemo(() => new Map(notes.map(n => [n.id, n])), [notes]);
  const noteTypesMap = useMemo(() => new Map(noteTypes.map(nt => [nt.id, nt])), [noteTypes]);
  const activeDecks = useMemo(() => decks.filter(d => !d.deletedAt), [decks]);

  const toast = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 2800);
  };

  const allActiveCards = useMemo(() => cards.filter(c => !c.deletedAt), [cards]);

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of notes) {
      if (n.deletedAt) continue;
      for (const t of n.tags || []) {
        counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [notes]);

  const sidebarCounts = useMemo(() => {
    const now = Date.now();
    return {
      all: allActiveCards.length,
      due: allActiveCards.filter(
        c =>
          c.queue !== 'suspended' &&
          c.queue !== 'userBuried' &&
          c.queue !== 'schedBuried' &&
          (c.state === 'New' || c.due <= now)
      ).length,
      fresh: allActiveCards.filter(c => c.state === 'New' && c.queue !== 'suspended').length,
      learn: allActiveCards.filter(
        c => (c.state === 'Learning' || c.state === 'Relearning') && c.queue !== 'suspended'
      ).length,
      review: allActiveCards.filter(c => c.state === 'Review' && c.queue !== 'suspended').length,
      suspended: allActiveCards.filter(c => c.queue === 'suspended').length,
      buried: allActiveCards.filter(
        c => c.queue === 'userBuried' || c.queue === 'schedBuried'
      ).length,
      leech: allActiveCards.filter(c => {
        const n = notesMap.get(c.noteId);
        return c.isLeech || (n?.tags || []).some(t => t.toLowerCase() === 'leech');
      }).length,
    };
  }, [allActiveCards, notesMap]);

  const filteredCards = useMemo(
    () =>
      filterCardsByQuery(query, {
        cards: allActiveCards,
        notesMap,
        decksMap,
        noteTypesMap,
      }).slice(0, 500),
    [query, allActiveCards, notesMap, decksMap, noteTypesMap]
  );

  const activeCard = useMemo(
    () => filteredCards.find(c => c.id === activeCardId) || null,
    [filteredCards, activeCardId]
  );
  const activeNote = activeCard ? notesMap.get(activeCard.noteId) : undefined;
  const activeNoteType = activeNote ? noteTypesMap.get(activeNote.noteTypeId) : undefined;

  const selectCardForEdit = (card: Card) => {
    setActiveCardId(card.id);
    const note = notesMap.get(card.noteId);
    if (note) {
      setEditFields({ ...note.fields });
      setEditTags((note.tags || []).join(', '));
    }
  };

  const toggleSelect = (cardId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === filteredCards.length && filteredCards.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredCards.map(c => c.id)));
    }
  };

  const selectedCardsList = useMemo(
    () => filteredCards.filter(c => selectedIds.has(c.id)),
    [filteredCards, selectedIds]
  );
  const selectedNoteIds = useMemo(
    () => Array.from(new Set(selectedCardsList.map(c => c.noteId))),
    [selectedCardsList]
  );

  const handleSaveInlineNote = async () => {
    if (!activeNote) return;
    const tags = editTags
      .split(/[,\s]+/)
      .map(t => t.trim())
      .filter(Boolean);
    await updateNoteAndSyncCards(activeNote.id, { fields: editFields, tags });
    toast('Perubahan note tersimpan.');
  };

  const handleExportSelected = async () => {
    if (selectedCardsList.length === 0) return;
    const selDeckIds = new Set(selectedCardsList.map(c => c.deckId));
    const selNoteIds = new Set(selectedCardsList.map(c => c.noteId));
    const selNotes = notes.filter(n => selNoteIds.has(n.id));
    const selNtIds = new Set(selNotes.map(n => n.noteTypeId));
    const bytes = await exportToApkg({
      decks: decks.filter(d => selDeckIds.has(d.id)),
      notes: selNotes,
      cards: selectedCardsList,
      noteTypes: noteTypes.filter(nt => selNtIds.has(nt.id)),
      revlog: revlog.filter(r => selectedIds.has(r.cardId)),
      includeScheduling: true,
    });
    downloadApkgBlob(bytes, `anki-shinkansen-selected-${selectedCardsList.length}.apkg`);
    toast(`Diekspor ${selectedCardsList.length} kartu ke .apkg.`);
  };

  return (
    <div className="space-y-4">
      {notice && (
        <div className="fixed bottom-5 right-5 z-50 bg-emerald-500 text-black text-xs font-bold px-4 py-2.5 rounded-xl shadow-2xl">
          {notice}
        </div>
      )}

      <div>
        <h2 className="text-2xl font-bold text-white tracking-tight">Anki Card Browser</h2>
        <p className="text-xs text-zinc-400 mt-1">
          Dukung sintaks Anki: <code className="text-zinc-300">deck:&quot;...&quot;</code>,{' '}
          <code className="text-zinc-300">tag:leech</code>,{' '}
          <code className="text-zinc-300">is:due</code>,{' '}
          <code className="text-zinc-300">-is:suspended</code>,{' '}
          <code className="text-zinc-300">flag:1</code>,{' '}
          <code className="text-zinc-300">prop:lapses&gt;=3</code>
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[220px_1fr] gap-4 items-start">
        {/* Left Sidebar */}
        <aside className="bg-zinc-950 border border-zinc-900 rounded-2xl p-3.5 space-y-4 max-h-[680px] overflow-y-auto custom-scrollbar text-xs">
          <div className="space-y-1">
            <div className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 px-2">
              Status
            </div>
            {[
              { label: 'Semua Kartu', q: '', count: sidebarCounts.all },
              { label: 'Jatuh Tempo', q: 'is:due', count: sidebarCounts.due },
              { label: 'Baru (New)', q: 'is:new', count: sidebarCounts.fresh },
              { label: 'Belajar (Learn)', q: 'is:learn', count: sidebarCounts.learn },
              { label: 'Review', q: 'is:review', count: sidebarCounts.review },
              { label: 'Suspended', q: 'is:suspended', count: sidebarCounts.suspended },
              { label: 'Buried', q: 'is:buried', count: sidebarCounts.buried },
              { label: 'Leech', q: 'is:leech', count: sidebarCounts.leech },
            ].map(item => (
              <button
                key={item.label}
                onClick={() => setQuery(item.q)}
                className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg transition ${
                  query === item.q
                    ? 'bg-emerald-500/15 text-emerald-300 font-semibold'
                    : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
                }`}
              >
                <span>{item.label}</span>
                <span className="font-mono text-[10px] opacity-70">{item.count}</span>
              </button>
            ))}
          </div>

          <div className="space-y-1 border-t border-zinc-900 pt-3">
            <div className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 px-2">
              Flags
            </div>
            {([1, 2, 3, 4, 5, 6, 7] as CardFlag[]).map(fl => (
              <button
                key={fl}
                onClick={() => setQuery(`flag:${fl}`)}
                className="w-full flex items-center space-x-2 px-2.5 py-1 rounded-lg text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              >
                <span className={`w-2 h-2 rounded-full ${FLAG_META[fl].dot}`} />
                <span>{FLAG_META[fl].label}</span>
              </button>
            ))}
          </div>

          <div className="space-y-1 border-t border-zinc-900 pt-3">
            <div className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 px-2">
              Decks
            </div>
            {activeDecks.map(d => (
              <button
                key={d.id}
                onClick={() => setQuery(`deck:"${d.name}"`)}
                className="w-full text-left truncate px-2.5 py-1 rounded-lg text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                title={d.name}
              >
                {d.name}
              </button>
            ))}
          </div>

          {allTags.length > 0 && (
            <div className="space-y-1 border-t border-zinc-900 pt-3">
              <div className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 px-2">
                Tags
              </div>
              {allTags.slice(0, 30).map(([tag, cnt]) => (
                <button
                  key={tag}
                  onClick={() => setQuery(`tag:${tag}`)}
                  className="w-full flex items-center justify-between px-2.5 py-1 rounded-lg text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                >
                  <span className="truncate">{tag}</span>
                  <span className="font-mono text-[10px] opacity-60">{cnt}</span>
                </button>
              ))}
            </div>
          )}

          <div className="space-y-1 border-t border-zinc-900 pt-3">
            <div className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 px-2">
              Note Types
            </div>
            {noteTypes.map(nt => (
              <button
                key={nt.id}
                onClick={() => setQuery(`note:"${nt.name}"`)}
                className="w-full text-left truncate px-2.5 py-1 rounded-lg text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              >
                {nt.name}
              </button>
            ))}
          </div>
        </aside>

        {/* Main Right Pane */}
        <div className="space-y-3 min-w-0">
          {/* Search Input */}
          <div className="relative">
            <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder='Contoh: deck:"Mulai Belajar" -is:suspended prop:lapses>=1'
              className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500 font-mono"
            />
          </div>

          {/* Bulk Action Bar */}
          {selectedIds.size > 0 && (
            <div className="bg-emerald-950/30 border border-emerald-800/50 rounded-2xl p-3 flex flex-wrap items-center gap-2 text-xs">
              <span className="font-bold text-emerald-300 font-mono mr-1">
                {selectedIds.size} dipilih
              </span>

              <select
                value={moveTargetDeckId}
                onChange={async e => {
                  const target = e.target.value;
                  if (!target) return;
                  await bulkUpdateCards(Array.from(selectedIds), { deckId: target });
                  setMoveTargetDeckId('');
                  toast(`${selectedIds.size} kartu dipindahkan.`);
                }}
                className="px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-200"
              >
                <option value="">Pindah Deck...</option>
                {activeDecks.map(d => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>

              <div className="flex items-center space-x-1">
                <input
                  type="text"
                  value={bulkTagInput}
                  onChange={e => setBulkTagInput(e.target.value)}
                  placeholder="Tambah tag..."
                  className="w-28 px-2 py-1 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-200"
                />
                <button
                  onClick={async () => {
                    if (!bulkTagInput.trim()) return;
                    await bulkModifyNoteTags(selectedNoteIds, {
                      add: bulkTagInput.split(/[,\s]+/),
                    });
                    setBulkTagInput('');
                    toast('Tag ditambahkan ke note terpilih.');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 inline-flex items-center space-x-1"
                >
                  <Tag className="w-3 h-3" />
                  <span>+Tag</span>
                </button>
              </div>

              <select
                onChange={async e => {
                  if (e.target.value === '') return;
                  const fl = parseInt(e.target.value, 10) as CardFlag;
                  await bulkUpdateCards(Array.from(selectedIds), { flags: fl });
                  e.target.value = '';
                  toast(`Flag ${FLAG_META[fl].label} diterapkan.`);
                }}
                defaultValue=""
                className="px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-200"
              >
                <option value="">Set Flag...</option>
                {([0, 1, 2, 3, 4, 5, 6, 7] as CardFlag[]).map(fl => (
                  <option key={fl} value={fl}>
                    {FLAG_META[fl].label}
                  </option>
                ))}
              </select>

              <button
                onClick={async () => {
                  await bulkToggleSuspendCards(Array.from(selectedIds), true);
                  toast('Kartu terpilih di-suspend.');
                }}
                className="px-2.5 py-1 rounded-lg bg-amber-950/60 hover:bg-amber-900/60 border border-amber-800/50 text-amber-300 inline-flex items-center space-x-1"
              >
                <Ban className="w-3 h-3" />
                <span>Suspend</span>
              </button>
              <button
                onClick={async () => {
                  await bulkToggleSuspendCards(Array.from(selectedIds), false);
                  toast('Kartu terpilih diaktifkan kembali.');
                }}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 inline-flex items-center space-x-1"
              >
                <PlayCircle className="w-3 h-3" />
                <span>Unsuspend</span>
              </button>
              <button
                onClick={async () => {
                  if (!confirm(`Reset jadwal ${selectedIds.size} kartu menjadi New (Forget)?`)) return;
                  await bulkResetCardsToNew(Array.from(selectedIds));
                  toast('Jadwal kartu direset ke New.');
                }}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 inline-flex items-center space-x-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Forget</span>
              </button>
              <button
                onClick={handleExportSelected}
                className="px-2.5 py-1 rounded-lg bg-cyan-950/60 hover:bg-cyan-900/60 border border-cyan-800/50 text-cyan-300 inline-flex items-center space-x-1"
              >
                <Download className="w-3 h-3" />
                <span>Export .apkg</span>
              </button>
              <button
                onClick={async () => {
                  if (!confirm(`Hapus ${selectedNoteIds.length} note terpilih beserta kartunya?`)) return;
                  await bulkSoftDeleteNotes(selectedNoteIds);
                  setSelectedIds(new Set());
                  toast('Note terpilih dihapus.');
                }}
                className="px-2.5 py-1 rounded-lg bg-rose-950/60 hover:bg-rose-900/60 border border-rose-800/50 text-rose-300 inline-flex items-center space-x-1"
              >
                <Trash2 className="w-3 h-3" />
                <span>Hapus</span>
              </button>
              <button
                onClick={() => setSelectedIds(new Set())}
                className="text-zinc-400 hover:text-white ml-auto"
              >
                Batal
              </button>
            </div>
          )}

          {/* Table */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl overflow-x-auto max-h-[380px] overflow-y-auto custom-scrollbar">
            <table className="w-full text-left border-collapse min-w-[680px]">
              <thead className="sticky top-0 bg-zinc-950 z-10">
                <tr className="border-b border-zinc-900 text-[10px] font-mono uppercase tracking-wider text-zinc-500">
                  <th className="py-2.5 px-3 w-8">
                    <input
                      type="checkbox"
                      checked={filteredCards.length > 0 && selectedIds.size === filteredCards.length}
                      onChange={toggleSelectAll}
                      className="accent-emerald-500"
                    />
                  </th>
                  <th className="py-2.5 px-3">Sort Field</th>
                  <th className="py-2.5 px-3">Deck</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Ivl / S / Lapses</th>
                  <th className="py-2.5 px-3">Due</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-900/70 text-xs">
                {filteredCards.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-zinc-500">
                      Tidak ada kartu yang cocok dengan filter.
                    </td>
                  </tr>
                ) : (
                  filteredCards.map(card => {
                    const note = notesMap.get(card.noteId);
                    const deck = decksMap.get(card.deckId);
                    const f = note?.fields || {};
                    const preview = f.Front || f.Text || f.Word || f.Pattern || Object.values(f)[0] || '(kosong)';
                    const isSelected = activeCardId === card.id;
                    return (
                      <tr
                        key={card.id}
                        onClick={() => selectCardForEdit(card)}
                        className={`cursor-pointer transition ${
                          isSelected ? 'bg-emerald-950/25' : 'hover:bg-zinc-900/40'
                        } ${card.queue === 'suspended' ? 'opacity-55' : ''}`}
                      >
                        <td className="py-2.5 px-3" onClick={e => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={selectedIds.has(card.id)}
                            onChange={() => toggleSelect(card.id)}
                            className="accent-emerald-500"
                          />
                        </td>
                        <td className="py-2.5 px-3 max-w-[260px]">
                          <div className="flex items-center space-x-1.5">
                            {card.flags > 0 && (
                              <Flag className={`w-3 h-3 shrink-0 fill-current ${FLAG_META[card.flags].color}`} />
                            )}
                            <span className="truncate font-medium text-zinc-100">{preview}</span>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-zinc-400 truncate max-w-[140px]">
                          {deck?.name || '-'}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[10px]">
                          {card.queue === 'suspended' ? (
                            <span className="text-amber-400">Suspended</span>
                          ) : card.queue === 'userBuried' || card.queue === 'schedBuried' ? (
                            <span className="text-blue-300">Buried</span>
                          ) : (
                            <span
                              className={
                                card.state === 'New'
                                  ? 'text-blue-400'
                                  : card.state === 'Review'
                                  ? 'text-emerald-400'
                                  : 'text-rose-400'
                              }
                            >
                              {card.state}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-zinc-400">
                          {card.reps > 0
                            ? `${Math.round(card.interval)}d · S:${card.stability.toFixed(1)} · L:${card.lapses}`
                            : '—'}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-zinc-500">
                          {new Date(card.due).toLocaleDateString('id-ID', {
                            day: '2-digit',
                            month: 'short',
                          })}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono text-zinc-500 px-1">
            <span>Menampilkan {filteredCards.length} kartu (maks 500)</span>
            <FolderInput className="w-3.5 h-3.5 opacity-50" />
          </div>

          {/* Inline Split Editor */}
          {activeCard && activeNote && activeNoteType && (
            <div className="bg-zinc-950 border border-zinc-800 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between flex-wrap gap-2 border-b border-zinc-900 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-white">
                    Editor Note: {activeNoteType.name}
                  </h3>
                  <p className="text-[11px] font-mono text-zinc-500">
                    Reps: {activeCard.reps} · Lapses: {activeCard.lapses} · S: {activeCard.stability.toFixed(2)}d · D: {activeCard.difficulty.toFixed(2)}
                  </p>
                </div>
                <button
                  onClick={handleSaveInlineNote}
                  className="inline-flex items-center space-x-1.5 px-4 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Simpan Perubahan</span>
                </button>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {activeNoteType.fields.map(fieldName => (
                  <div key={fieldName} className="space-y-1">
                    <label className="text-xs text-zinc-400">{fieldName}</label>
                    <textarea
                      rows={2}
                      value={editFields[fieldName] || ''}
                      onChange={e =>
                        setEditFields(prev => ({ ...prev, [fieldName]: e.target.value }))
                      }
                      className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white outline-none focus:border-emerald-500"
                    />
                  </div>
                ))}
              </div>
              <div className="space-y-1">
                <label className="text-xs text-zinc-400">Tags</label>
                <input
                  type="text"
                  value={editTags}
                  onChange={e => setEditTags(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white outline-none focus:border-emerald-500 font-mono"
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
