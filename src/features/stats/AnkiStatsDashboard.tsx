import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Award,
  BarChart2,
  Brain,
  CheckCircle2,
  Clock,
  Filter,
  Flame,
  Layers,
  Loader2,
  PauseCircle,
  Play,
  RefreshCw,
  Sliders,
  Sparkles,
  TrendingUp,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { DEFAULT_PRESET } from '../../db/defaults';
import { bulkToggleSuspendCards, savePreset, updateNoteAndSyncCards } from '../../db/repository';
import {
  computeAnswerButtons,
  computeCardMaturity,
  computeForgettingCurve,
  computeFutureDueForecast,
  computeHeatmapAndStreak,
  computeHourlyPerformance,
  computeIntervalsAndMemoryState,
  computeReviewHistorySeries,
  computeTodayPulse,
  computeTrueRetentionMatrix,
  computeWeakPointRadar,
  filterAnalyticsScope,
  type AnalyticsTimeframe,
} from '../../engine/analytics';
import {
  optimizeFsrsFromRevlog,
  simulateFsrsWorkload,
  type FsrsOptimizationResult,
} from '../../engine/fsrsLab';
import type { FilteredStudyConfig } from '../review/AnkiReviewer';
import type { Card, Deck, DeckPreset, Note, NoteType, RevlogEntry } from '../../types/anki';

export interface AnkiStatsDashboardProps {
  decks: Deck[];
  cards: Card[];
  notes: Note[];
  noteTypes: NoteType[];
  presets: DeckPreset[];
  revlog: RevlogEntry[];
  onStartFilteredStudy: (config: FilteredStudyConfig) => void;
}

type StatsSubTab = 'overview' | 'workload' | 'memory' | 'leeches';

interface LeechModalState {
  card: Card;
  note: Note;
  deckName: string;
  preview: string;
  kind: string;
  supportedFields: string[];
  loading: boolean;
  saving: boolean;
  error: string | null;
  diagnosis: string;
  suggestion: string;
  editedFields: Record<string, string>;
  hasResult: boolean;
}

const HEATMAP_LEVEL_CLASSES: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'bg-zinc-900 border-zinc-800/80',
  1: 'bg-emerald-950 border-emerald-900/80',
  2: 'bg-emerald-800/80 border-emerald-700/70',
  3: 'bg-emerald-600 border-emerald-500/70',
  4: 'bg-emerald-400 border-emerald-300/80',
};

const MATURITY_COLORS = {
  new: '#3b82f6',
  learning: '#f43f5e',
  relearning: '#fb7185',
  young: '#f59e0b',
  mature: '#10b981',
  suspended: '#52525b',
  buried: '#8b5cf6',
};

const TOOLTIP_STYLE = {
  backgroundColor: '#09090b',
  border: '1px solid #27272a',
  borderRadius: '0.75rem',
  fontSize: '12px',
  color: '#f4f4f5',
};

function mapImprovedFieldsForNote(
  rawImproved: Record<string, string> | undefined,
  kind: string,
  supportedFields: string[]
): Record<string, string> {
  if (!rawImproved || typeof rawImproved !== 'object') return {};
  const mapped: Record<string, string> = {};
  const allowedSet = new Set(supportedFields);

  for (const [k, v] of Object.entries(rawImproved)) {
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;

    let targetKey = k;
    if (kind === 'japanese_bunpou' && k === 'BreakdownId' && allowedSet.has('ExplanationId')) {
      targetKey = 'ExplanationId';
    }
    if (allowedSet.size === 0 || allowedSet.has(targetKey)) {
      mapped[targetKey] = trimmed;
    }
  }
  return mapped;
}

export default function AnkiStatsDashboard({
  decks,
  cards,
  notes,
  noteTypes,
  presets,
  revlog,
  onStartFilteredStudy,
}: AnkiStatsDashboardProps) {
  const [subTab, setSubTab] = useState<StatsSubTab>('overview');
  const [deckId, setDeckId] = useState<string>('all');
  const [tag, setTag] = useState<string>('all');
  const [timeframeDays, setTimeframeDays] = useState<AnalyticsTimeframe>(30);

  // Workload & history controls
  const [forecastHorizon, setForecastHorizon] = useState<30 | 90 | 365>(30);
  const [historyMetric, setHistoryMetric] = useState<'count' | 'minutes'>('count');

  // Simulator controls (isolated from 11 analytics memos)
  const [simNewPerDay, setSimNewPerDay] = useState<number>(20);
  const [simRetention, setSimRetention] = useState<number>(0.88);
  const [simHorizon, setSimHorizon] = useState<30 | 90 | 180 | 365>(90);

  // Optimizer state (strictly button-triggered)
  const [optResult, setOptResult] = useState<FsrsOptimizationResult | null>(null);
  const [optUsedGlobalFallback, setOptUsedGlobalFallback] = useState(false);
  const [applyingWeights, setApplyingWeights] = useState(false);

  // Toast & Leech AI Modal state
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [suspendingCardId, setSuspendingCardId] = useState<string | null>(null);
  const [leechModal, setLeechModal] = useState<LeechModalState | null>(null);

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => {
      setToastMsg(prev => (prev === msg ? null : prev));
    }, 4000);
  };

  const activeDecks = useMemo(
    () => decks.filter(d => !d.deletedAt).sort((a, b) => a.name.localeCompare(b.name)),
    [decks]
  );

  const availableTags = useMemo(() => {
    const tagSet = new Set<string>();
    for (const n of notes) {
      if (n.deletedAt) continue;
      for (const t of n.tags || []) {
        const clean = t.trim();
        if (clean) tagSet.add(clean);
      }
    }
    return Array.from(tagSet).sort((a, b) => a.localeCompare(b));
  }, [notes]);

  const activePreset = useMemo<DeckPreset>(() => {
    const validPresets = presets.filter(p => !p.deletedAt);
    if (deckId !== 'all') {
      const selectedDeck = activeDecks.find(d => d.id === deckId);
      if (selectedDeck) {
        const deckPreset = validPresets.find(p => p.id === selectedDeck.presetId);
        if (deckPreset) return deckPreset;
      }
    }
    return (
      validPresets.find(p => p.id === 'preset-default') ||
      validPresets[0] ||
      DEFAULT_PRESET
    );
  }, [presets, activeDecks, deckId]);

  const rolloverHour = activePreset.rolloverHour ?? 4;

  // Global analytics scope
  const scoped = useMemo(
    () =>
      filterAnalyticsScope({
        decks,
        cards,
        notes,
        revlog,
        deckId,
        tag,
        timeframeDays,
        rolloverHour,
      }),
    [decks, cards, notes, revlog, deckId, tag, timeframeDays, rolloverHour]
  );

  // 11 Analytics Memos (isolated from Simulator sliders)
  const todayPulse = useMemo(
    () => computeTodayPulse(scoped.scopedCards, scoped.scopedRevlogAllTime, rolloverHour),
    [scoped.scopedCards, scoped.scopedRevlogAllTime, rolloverHour]
  );

  const retentionMatrix = useMemo(
    () =>
      computeTrueRetentionMatrix(
        scoped.scopedRevlogAllTime,
        activePreset.desiredRetention ?? 0.88,
        rolloverHour
      ),
    [scoped.scopedRevlogAllTime, activePreset.desiredRetention, rolloverHour]
  );

  const heatmap = useMemo(
    () => computeHeatmapAndStreak(scoped.scopedRevlogAllTime, rolloverHour),
    [scoped.scopedRevlogAllTime, rolloverHour]
  );

  const maturity = useMemo(
    () => computeCardMaturity(scoped.scopedCards),
    [scoped.scopedCards]
  );

  const futureDue = useMemo(
    () => computeFutureDueForecast(scoped.scopedCards, forecastHorizon, rolloverHour),
    [scoped.scopedCards, forecastHorizon, rolloverHour]
  );

  const reviewHistory = useMemo(
    () => computeReviewHistorySeries(scoped.scopedRevlogInWindow, timeframeDays, rolloverHour),
    [scoped.scopedRevlogInWindow, timeframeDays, rolloverHour]
  );

  const answerButtons = useMemo(
    () => computeAnswerButtons(scoped.scopedRevlogInWindow),
    [scoped.scopedRevlogInWindow]
  );

  const hourlyPerf = useMemo(
    () => computeHourlyPerformance(scoped.scopedRevlogInWindow),
    [scoped.scopedRevlogInWindow]
  );

  const memoryState = useMemo(
    () => computeIntervalsAndMemoryState(scoped.scopedCards, activePreset),
    [scoped.scopedCards, activePreset]
  );

  const forgettingCurve = useMemo(
    () => computeForgettingCurve(scoped.scopedRevlogInWindow),
    [scoped.scopedRevlogInWindow]
  );

  const weakRadar = useMemo(
    () =>
      computeWeakPointRadar(
        scoped.scopedCards,
        notes,
        scoped.scopedDecks,
        scoped.scopedRevlogInWindow
      ),
    [scoped.scopedCards, notes, scoped.scopedDecks, scoped.scopedRevlogInWindow]
  );

  // Isolated Simulator Memo (slider drags only recompute this)
  const workloadSim = useMemo(
    () =>
      simulateFsrsWorkload({
        cards: scoped.scopedCards,
        preset: activePreset,
        newCardsPerDay: simNewPerDay,
        desiredRetention: simRetention,
        horizonDays: simHorizon,
        avgSecPerCard: todayPulse.avgSecondsPerCard,
      }),
    [
      scoped.scopedCards,
      activePreset,
      simNewPerDay,
      simRetention,
      simHorizon,
      todayPulse.avgSecondsPerCard,
    ]
  );

  // Heatmap arranged into 53 weekly columns x 7 weekday rows
  const heatmapColumns = useMemo(() => {
    type HeatmapDay = (typeof heatmap.days)[number] | null;
    const cols: HeatmapDay[][] = [];
    if (heatmap.days.length === 0) return cols;
    let currentCol: HeatmapDay[] = Array(heatmap.days[0].weekday).fill(null);
    for (const day of heatmap.days) {
      currentCol.push(day);
      if (currentCol.length === 7) {
        cols.push(currentCol);
        currentCol = [];
      }
    }
    if (currentCol.length > 0) {
      while (currentCol.length < 7) currentCol.push(null);
      cols.push(currentCol);
    }
    return cols;
  }, [heatmap.days]);

  const maturityPieData = useMemo(
    () =>
      [
        { name: 'New', value: maturity.newCount, color: MATURITY_COLORS.new },
        { name: 'Learning', value: maturity.learningCount, color: MATURITY_COLORS.learning },
        { name: 'Relearning', value: maturity.relearningCount, color: MATURITY_COLORS.relearning },
        { name: 'Young (<21h)', value: maturity.youngCount, color: MATURITY_COLORS.young },
        { name: 'Mature (≥21h)', value: maturity.matureCount, color: MATURITY_COLORS.mature },
        { name: 'Suspended', value: maturity.suspendedCount, color: MATURITY_COLORS.suspended },
        { name: 'Buried', value: maturity.buriedCount, color: MATURITY_COLORS.buried },
      ].filter(item => item.value > 0),
    [maturity]
  );

  const handleRunOptimizer = () => {
    const scopedResult = optimizeFsrsFromRevlog(scoped.scopedRevlogAllTime, activePreset);
    if (scopedResult.sampleSize < 20 && (deckId !== 'all' || tag !== 'all')) {
      const globalResult = optimizeFsrsFromRevlog(revlog, activePreset);
      if (globalResult.sampleSize >= 20) {
        setOptResult(globalResult);
        setOptUsedGlobalFallback(true);
        return;
      }
    }
    setOptResult(scopedResult);
    setOptUsedGlobalFallback(false);
  };

  const handleApplyOptimizedWeights = async () => {
    if (!optResult || optResult.sampleSize < 20) return;
    setApplyingWeights(true);
    try {
      await savePreset({
        ...activePreset,
        fsrsParameters: optResult.optimizedWeights,
      });
      showToast(
        `Bobot FSRS diterapkan ke preset "${activePreset.name}" tanpa mengacak jadwal kartu yang sudah ada.`
      );
    } finally {
      setApplyingWeights(false);
    }
  };

  const handleCramLeeches = () => {
    const parts: string[] = [];
    if (deckId !== 'all') {
      const selectedDeck = activeDecks.find(d => d.id === deckId);
      if (selectedDeck) {
        parts.push(`deck:"${selectedDeck.name.replace(/"/g, '\\"')}"`);
      }
    }
    if (tag !== 'all') {
      parts.push(`tag:"${tag.replace(/"/g, '\\"')}"`);
    }
    parts.push('prop:lapses>=1');

    onStartFilteredStudy({
      title: 'Cram Kartu Leech & Rawan Lupa',
      query: parts.join(' '),
      limit: 40,
      order: 'lapsesDescending',
      previewOnly: false,
    });
  };

  const fetchLeechReformulation = async (
    kind: string,
    fields: Record<string, string>,
    lapses: number,
    supportedFields: string[]
  ) => {
    setLeechModal(prev =>
      prev ? { ...prev, loading: true, error: null } : prev
    );
    try {
      const res = await fetch('/api/ai/reformulate-leech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, fields, lapses }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Server mengembalikan status ${res.status}`);
      }
      const mapped = mapImprovedFieldsForNote(data.improvedFields, kind, supportedFields);
      const initialEdits: Record<string, string> = {};
      for (const fieldName of supportedFields) {
        if (mapped[fieldName] !== undefined) {
          initialEdits[fieldName] = mapped[fieldName];
        } else if (fields[fieldName] !== undefined) {
          initialEdits[fieldName] = fields[fieldName];
        }
      }
      if (Object.keys(initialEdits).length === 0) {
        for (const [k, v] of Object.entries(mapped)) {
          initialEdits[k] = v;
        }
      }

      setLeechModal(prev =>
        prev
          ? {
              ...prev,
              loading: false,
              error: null,
              diagnosis: String(data.diagnosis || ''),
              suggestion: String(data.suggestion || ''),
              editedFields: initialEdits,
              hasResult: true,
            }
          : prev
      );
    } catch (err: any) {
      setLeechModal(prev =>
        prev
          ? {
              ...prev,
              loading: false,
              error: err?.message || 'Gagal menghubungi AI Reformulate. Periksa koneksi lalu coba lagi.',
            }
          : prev
      );
    }
  };

  const handleOpenReformulate = (item: {
    card: Card;
    note: Note | undefined;
    deckName: string;
    preview: string;
  }) => {
    if (!item.note) return;
    const nt = noteTypes.find(t => t.id === item.note!.noteTypeId);
    const kind = nt?.kind ?? 'basic';
    const supportedFields =
      nt && nt.fields.length > 0 ? nt.fields : Object.keys(item.note.fields || {});

    setLeechModal({
      card: item.card,
      note: item.note,
      deckName: item.deckName,
      preview: item.preview,
      kind,
      supportedFields,
      loading: true,
      saving: false,
      error: null,
      diagnosis: '',
      suggestion: '',
      editedFields: {},
      hasResult: false,
    });

    void fetchLeechReformulation(kind, item.note.fields, item.card.lapses, supportedFields);
  };

  const handleSaveReformulatedNote = async () => {
    if (!leechModal || !leechModal.hasResult) return;
    setLeechModal(prev => (prev ? { ...prev, saving: true, error: null } : prev));
    try {
      const allowedSet = new Set(leechModal.supportedFields);
      const filteredPatch: Record<string, string> = {};
      for (const [k, v] of Object.entries(leechModal.editedFields)) {
        if ((allowedSet.size === 0 || allowedSet.has(k)) && typeof v === 'string') {
          filteredPatch[k] = v;
        }
      }
      await updateNoteAndSyncCards(leechModal.note.id, {
        fields: {
          ...leechModal.note.fields,
          ...filteredPatch,
        },
      });
      setLeechModal(null);
      showToast('Kartu leech berhasil diperbarui di tempat tanpa mereset jadwal FSRS.');
    } catch (err: any) {
      setLeechModal(prev =>
        prev
          ? { ...prev, saving: false, error: err?.message || 'Gagal menyimpan perubahan kartu.' }
          : prev
      );
    }
  };

  const handleSuspendCard = async (card: Card) => {
    setSuspendingCardId(card.id);
    try {
      await bulkToggleSuspendCards([card.id], true);
      showToast('Kartu berhasil disuspend sementara.');
    } finally {
      setSuspendingCardId(null);
    }
  };

  const SUB_TABS: Array<{
    id: StatsSubTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'overview', label: 'Ringkasan', icon: BarChart2 },
    { id: 'workload', label: 'Beban & Pola', icon: Activity },
    { id: 'memory', label: 'Memori FSRS & Simulator', icon: Brain },
    { id: 'leeches', label: 'Radar Leech', icon: AlertTriangle },
  ];

  return (
    <div className="space-y-6">
      {/* Header & Global Filter Bar */}
      <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
              Statistik &amp; Analitik FSRS-5
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              11 modul metrik Anki + Simulator Beban + Optimizer Revlog Nyata (rollover {rolloverHour}:00, target retensi {Math.round((activePreset.desiredRetention ?? 0.88) * 100)}%).
            </p>
          </div>
          <div className="flex items-center gap-2 text-[11px] font-mono text-zinc-400 bg-zinc-900/70 border border-zinc-800 px-3 py-1.5 rounded-xl self-start sm:self-auto">
            <Layers className="w-3.5 h-3.5 text-emerald-400" />
            <span>{scoped.scopedCards.length} kartu</span>
            <span className="text-zinc-600">·</span>
            <span>{scoped.scopedRevlogInWindow.length} log</span>
          </div>
        </div>

        {/* Filter Controls */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
          <div className="md:col-span-4 flex items-center gap-2">
            <Filter className="w-4 h-4 text-zinc-500 shrink-0" />
            <select
              aria-label="Filter Deck"
              value={deckId}
              onChange={e => setDeckId(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white outline-none focus:border-emerald-500"
            >
              <option value="all">Semua Deck</option>
              {activeDecks.map(d => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-4">
            <select
              aria-label="Filter Tag"
              value={tag}
              onChange={e => setTag(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white outline-none focus:border-emerald-500"
            >
              <option value="all">Semua Tag</option>
              {availableTags.map(t => (
                <option key={t} value={t}>
                  #{t}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-4 flex items-center justify-start md:justify-end gap-1.5 flex-wrap">
            {([30, 90, 365, 'all'] as AnalyticsTimeframe[]).map(tf => (
              <button
                key={String(tf)}
                type="button"
                onClick={() => setTimeframeDays(tf)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition ${
                  timeframeDays === tf
                    ? 'bg-emerald-500 text-black'
                    : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200 border border-zinc-800'
                }`}
              >
                {tf === 'all' ? 'Semua' : `${tf} Hari`}
              </button>
            ))}
          </div>
        </div>

        {/* Sub-Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto pt-1 border-t border-zinc-900">
          {SUB_TABS.map(tab => {
            const Icon = tab.icon;
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition ${
                  active
                    ? 'bg-zinc-800 text-white shadow'
                    : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/70'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? 'text-emerald-400' : ''}`} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {toastMsg && (
        <div className="bg-emerald-950/50 border border-emerald-800/60 text-emerald-200 rounded-2xl px-4 py-3 text-xs flex items-center justify-between gap-3">
          <div className="flex items-center space-x-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{toastMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMsg(null)}
            className="text-emerald-400 hover:text-emerald-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* TAB 1: OVERVIEW */}
      {subTab === 'overview' && (
        <div className="space-y-6">
          {/* 1. Today's Pulse */}
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center space-x-1.5 text-cyan-400 text-[11px] font-mono uppercase">
                <BarChart2 className="w-3.5 h-3.5" />
                <span>Review Hari Ini</span>
              </div>
              <p className="text-2xl font-bold font-mono text-white">{todayPulse.todayReviews}</p>
              <p className="text-[11px] text-zinc-500">Again: {todayPulse.againCount}</p>
            </div>

            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center space-x-1.5 text-emerald-400 text-[11px] font-mono uppercase">
                <TrendingUp className="w-3.5 h-3.5" />
                <span>Pass Rate</span>
              </div>
              <p className="text-2xl font-bold font-mono text-white">
                {todayPulse.passRatePct !== null ? `${todayPulse.passRatePct}%` : '—'}
              </p>
              <p className="text-[11px] text-zinc-500">Hari ini</p>
            </div>

            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center space-x-1.5 text-violet-400 text-[11px] font-mono uppercase">
                <Clock className="w-3.5 h-3.5" />
                <span>Waktu Belajar</span>
              </div>
              <p className="text-2xl font-bold font-mono text-white">{todayPulse.todayMinutes}m</p>
              <p className="text-[11px] text-zinc-500">{todayPulse.avgSecondsPerCard}s / kartu</p>
            </div>

            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center space-x-1.5 text-blue-400 text-[11px] font-mono uppercase">
                <Zap className="w-3.5 h-3.5" />
                <span>Kartu Baru</span>
              </div>
              <p className="text-2xl font-bold font-mono text-white">{todayPulse.newStudiedToday}</p>
              <p className="text-[11px] text-zinc-500">Dipelajari hari ini</p>
            </div>

            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center space-x-1.5 text-amber-400 text-[11px] font-mono uppercase">
                <Layers className="w-3.5 h-3.5" />
                <span>Sisa Due</span>
              </div>
              <p className="text-2xl font-bold font-mono text-white">{todayPulse.remainingDueNow}</p>
              <p className="text-[11px] text-zinc-500">~{todayPulse.estimatedMinutesLeft} menit lagi</p>
            </div>

            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1.5">
              <div className="flex items-center space-x-1.5 text-orange-400 text-[11px] font-mono uppercase">
                <Flame className="w-3.5 h-3.5" />
                <span>Streak</span>
              </div>
              <p className="text-2xl font-bold font-mono text-white">{heatmap.currentStreak}h</p>
              <p className="text-[11px] text-zinc-500">Rekor: {heatmap.longestStreak} hari</p>
            </div>
          </div>

          {/* 2. True Retention Matrix */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-white">True Retention Matrix</h3>
                <p className="text-xs text-zinc-400">
                  Khusus kartu Review (mengecualikan Learning &amp; Relearning agar tidak bias).
                </p>
              </div>
              <span className="text-xs font-mono px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-700/40 text-emerald-300 self-start sm:self-auto">
                Target FSRS: {retentionMatrix.targetPct}%
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left border-collapse">
                <thead>
                  <tr className="border-b border-zinc-900 text-zinc-500 font-mono uppercase text-[10px]">
                    <th className="py-2 pr-4">Rentang</th>
                    <th className="py-2 px-3">Young (&lt;21h)</th>
                    <th className="py-2 px-3">Mature (≥21h)</th>
                    <th className="py-2 pl-3 text-right">Total True Retention</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-900/70">
                  {retentionMatrix.rows.map(row => (
                    <tr key={row.label} className="text-zinc-200">
                      <td className="py-2.5 pr-4 font-semibold">{row.label}</td>
                      <td className="py-2.5 px-3 font-mono">
                        {row.youngPct !== null ? (
                          <span>
                            {row.youngPct}%{' '}
                            <span className="text-zinc-500">
                              ({row.youngPassed}/{row.youngTotal})
                            </span>
                          </span>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono">
                        {row.maturePct !== null ? (
                          <span>
                            {row.maturePct}%{' '}
                            <span className="text-zinc-500">
                              ({row.maturePassed}/{row.matureTotal})
                            </span>
                          </span>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </td>
                      <td className="py-2.5 pl-3 text-right font-mono font-bold">
                        {row.totalPct !== null ? (
                          <span
                            className={
                              row.totalPct >= retentionMatrix.targetPct - 3
                                ? 'text-emerald-400'
                                : 'text-amber-400'
                            }
                          >
                            {row.totalPct}%{' '}
                            <span className="text-zinc-500 font-normal">
                              ({row.totalPassed}/{row.totalCount})
                            </span>
                          </span>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="text-xs text-zinc-400 bg-zinc-900/50 border border-zinc-800/80 rounded-xl px-3.5 py-2.5">
              {retentionMatrix.calibrationNote}
            </p>
          </div>

          {/* 3. 365-Day Heatmap & True Streak */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-white">Heatmap Aktivitas 365 Hari</h3>
                <p className="text-xs text-zinc-400">
                  Hari aktif: {heatmap.daysStudied}/365 ({heatmap.pctDaysStudied}%) · Rata-rata{' '}
                  {heatmap.avgPerStudiedDay} review/hari aktif · Maks {heatmap.maxDayCount} review
                </p>
              </div>
              <div className="flex items-center gap-1.5 text-[10px] text-zinc-500">
                <span>Sedikit</span>
                {([0, 1, 2, 3, 4] as const).map(lvl => (
                  <span
                    key={lvl}
                    className={`w-3 h-3 rounded-sm border ${HEATMAP_LEVEL_CLASSES[lvl]}`}
                  />
                ))}
                <span>Padat</span>
              </div>
            </div>

            <div className="overflow-x-auto pb-1">
              <div className="inline-flex gap-1 min-w-max">
                {heatmapColumns.map((col, colIdx) => (
                  <div key={colIdx} className="grid grid-rows-7 gap-1">
                    {col.map((day, rowIdx) =>
                      day ? (
                        <div
                          key={day.dateKey}
                          title={`${day.dateKey}: ${day.count} review`}
                          className={`w-3 h-3 rounded-sm border transition ${HEATMAP_LEVEL_CLASSES[day.level]}`}
                        />
                      ) : (
                        <div key={`empty-${colIdx}-${rowIdx}`} className="w-3 h-3" />
                      )
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* 4. Card Maturity Donut & Breakdown */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white">
                Kematangan Kartu ({maturity.totalCount} Total)
              </h3>
              <span className="text-xs font-mono text-zinc-500">
                Mature: {maturity.matureCount} · Young: {maturity.youngCount}
              </span>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
              <div className="lg:col-span-5 h-60">
                {maturityPieData.length > 0 ? (
                  <ResponsiveContainer width="100%" height={240} minWidth={0}>
                    <PieChart>
                      <Pie
                        data={maturityPieData}
                        dataKey="value"
                        nameKey="name"
                        innerRadius={56}
                        outerRadius={88}
                        paddingAngle={2}
                      >
                        {maturityPieData.map(entry => (
                          <Cell key={entry.name} fill={entry.color} />
                        ))}
                      </Pie>
                      <Tooltip contentStyle={TOOLTIP_STYLE} />
                      <Legend wrapperStyle={{ fontSize: '11px' }} />
                    </PieChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="h-full flex items-center justify-center text-xs text-zinc-500">
                    Belum ada kartu dalam cakupan filter ini.
                  </div>
                )}
              </div>

              <div className="lg:col-span-7 space-y-2.5">
                {[
                  { label: 'Baru (New)', count: maturity.newCount, color: 'bg-blue-500' },
                  { label: 'Learning', count: maturity.learningCount, color: 'bg-rose-500' },
                  { label: 'Relearning', count: maturity.relearningCount, color: 'bg-rose-400' },
                  { label: 'Young (< 21 hari)', count: maturity.youngCount, color: 'bg-amber-500' },
                  { label: 'Mature (≥ 21 hari)', count: maturity.matureCount, color: 'bg-emerald-500' },
                  { label: 'Suspended', count: maturity.suspendedCount, color: 'bg-zinc-600' },
                  { label: 'Buried', count: maturity.buriedCount, color: 'bg-violet-500' },
                ].map(item => {
                  const pct =
                    maturity.totalCount > 0 ? Math.round((item.count / maturity.totalCount) * 100) : 0;
                  return (
                    <div key={item.label} className="space-y-1">
                      <div className="flex justify-between text-xs">
                        <span className="text-zinc-300">{item.label}</span>
                        <span className="font-mono text-zinc-400">
                          {item.count} ({pct}%)
                        </span>
                      </div>
                      <div className="h-2 w-full rounded-full bg-zinc-900 overflow-hidden">
                        <div
                          className={`h-full rounded-full ${item.color}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: WORKLOAD & PATTERNS */}
      {subTab === 'workload' && (
        <div className="space-y-6">
          {/* 5. Future Due Forecast */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-white">Prakiraan Jatuh Tempo (Future Due)</h3>
                <p className="text-xs text-zinc-400">
                  Total {futureDue.totalInHorizon} review · Rata-rata {futureDue.avgPerDay}/hari · Puncak{' '}
                  {futureDue.peakDay} ({futureDue.peakCount}) · Backlog {futureDue.backlogCount}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {([30, 90, 365] as const).map(h => (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setForecastHorizon(h)}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                      forecastHorizon === h
                        ? 'bg-emerald-500 text-black'
                        : 'bg-zinc-900 text-zinc-400 border border-zinc-800'
                    }`}
                  >
                    {h}h
                  </button>
                ))}
              </div>
            </div>

            <div className="h-72">
              <ResponsiveContainer width="100%" height={288} minWidth={0}>
                <ComposedChart data={futureDue.series}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                  <XAxis dataKey="label" stroke="#71717a" fontSize={11} minTickGap={18} />
                  <YAxis yAxisId="left" stroke="#71717a" fontSize={11} />
                  <YAxis yAxisId="right" orientation="right" stroke="#38bdf8" fontSize={11} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  <Bar yAxisId="left" dataKey="backlog" name="Backlog" stackId="a" fill="#f43f5e" />
                  <Bar yAxisId="left" dataKey="youngDue" name="Young" stackId="a" fill="#f59e0b" />
                  <Bar yAxisId="left" dataKey="matureDue" name="Mature" stackId="a" fill="#10b981" />
                  <Line
                    yAxisId="right"
                    type="monotone"
                    dataKey="cumulative"
                    name="Kumulatif"
                    stroke="#38bdf8"
                    dot={false}
                    strokeWidth={2}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* 6. Review History */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-white">Riwayat Review</h3>
                <p className="text-xs text-zinc-400">
                  Distribusi review menurut tipe belajar &amp; kematangan kartu.
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setHistoryMetric('count')}
                  className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                    historyMetric === 'count'
                      ? 'bg-emerald-500 text-black'
                      : 'bg-zinc-900 text-zinc-400 border border-zinc-800'
                  }`}
                >
                  Jumlah Kartu
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryMetric('minutes')}
                  className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                    historyMetric === 'minutes'
                      ? 'bg-emerald-500 text-black'
                      : 'bg-zinc-900 text-zinc-400 border border-zinc-800'
                  }`}
                >
                  Menit
                </button>
              </div>
            </div>

            <div className="h-72">
              {reviewHistory.length > 0 ? (
                <ResponsiveContainer width="100%" height={288} minWidth={0}>
                  <BarChart data={reviewHistory}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                    <XAxis dataKey="label" stroke="#71717a" fontSize={11} minTickGap={16} />
                    <YAxis stroke="#71717a" fontSize={11} />
                    <Tooltip contentStyle={TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Bar
                      dataKey={historyMetric === 'count' ? 'learn' : 'learnMin'}
                      name="Learn"
                      stackId="hist"
                      fill="#3b82f6"
                    />
                    <Bar
                      dataKey={historyMetric === 'count' ? 'young' : 'youngMin'}
                      name="Young"
                      stackId="hist"
                      fill="#f59e0b"
                    />
                    <Bar
                      dataKey={historyMetric === 'count' ? 'mature' : 'matureMin'}
                      name="Mature"
                      stackId="hist"
                      fill="#10b981"
                    />
                    <Bar
                      dataKey={historyMetric === 'count' ? 'relearn' : 'relearnMin'}
                      name="Relearn"
                      stackId="hist"
                      fill="#f43f5e"
                    />
                    <Bar
                      dataKey={historyMetric === 'count' ? 'filtered' : 'filteredMin'}
                      name="Filtered"
                      stackId="hist"
                      fill="#8b5cf6"
                    />
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-full flex items-center justify-center text-xs text-zinc-500">
                  Belum ada riwayat review pada rentang waktu ini.
                </div>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* 7. Answer Buttons + Hard Misuse Warning */}
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
              <div>
                <h3 className="text-sm font-bold text-white">Distribusi Tombol Jawaban (%)</h3>
                <p className="text-xs text-zinc-400">
                  Memantau kebiasaan menekan Again, Hard, Good, dan Easy.
                </p>
              </div>

              {answerButtons.hardButtonMisuseWarning && (
                <div className="bg-amber-950/40 border border-amber-800/60 rounded-xl p-3 text-xs text-amber-200 flex items-start space-x-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>{answerButtons.hardButtonMisuseWarning}</span>
                </div>
              )}

              <div className="h-64">
                <ResponsiveContainer width="100%" height={256} minWidth={0}>
                  <BarChart data={answerButtons.groups}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                    <XAxis dataKey="name" stroke="#71717a" fontSize={11} />
                    <YAxis stroke="#71717a" fontSize={11} domain={[0, 100]} unit="%" />
                    <Tooltip contentStyle={TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Bar dataKey="againPct" name="Again %" stackId="btn" fill="#f43f5e" />
                    <Bar dataKey="hardPct" name="Hard %" stackId="btn" fill="#f59e0b" />
                    <Bar dataKey="goodPct" name="Good %" stackId="btn" fill="#10b981" />
                    <Bar dataKey="easyPct" name="Easy %" stackId="btn" fill="#38bdf8" />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            {/* 8. Hourly Performance & Fatigue */}
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-white">Performa &amp; Kelelahan Per Jam</h3>
                  <p className="text-xs text-zinc-400">Volume review vs retensi nyata 24 jam.</p>
                </div>
                <div className="flex flex-wrap gap-1.5 text-[11px] font-mono">
                  {hourlyPerf.goldenHourLabel && (
                    <span className="px-2 py-1 rounded-lg bg-emerald-500/15 text-emerald-300 border border-emerald-700/40">
                      Golden: {hourlyPerf.goldenHourLabel}
                    </span>
                  )}
                  {hourlyPerf.fatigueHourLabel && (
                    <span className="px-2 py-1 rounded-lg bg-rose-500/15 text-rose-300 border border-rose-700/40">
                      Lelah: {hourlyPerf.fatigueHourLabel}
                    </span>
                  )}
                </div>
              </div>

              <div className="h-64">
                <ResponsiveContainer width="100%" height={256} minWidth={0}>
                  <ComposedChart data={hourlyPerf.series}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                    <XAxis dataKey="label" stroke="#71717a" fontSize={10} interval={2} />
                    <YAxis yAxisId="left" stroke="#71717a" fontSize={11} />
                    <YAxis
                      yAxisId="right"
                      orientation="right"
                      domain={[0, 100]}
                      unit="%"
                      stroke="#10b981"
                      fontSize={11}
                    />
                    <Tooltip contentStyle={TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Bar
                      yAxisId="left"
                      dataKey="totalReviews"
                      name="Total Review"
                      fill="#3f3f46"
                    />
                    <Line
                      yAxisId="right"
                      type="monotone"
                      dataKey="trueRetentionPct"
                      name="Retensi %"
                      stroke="#10b981"
                      strokeWidth={2}
                      connectNulls
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: MEMORY FSRS & SIMULATOR */}
      {subTab === 'memory' && (
        <div className="space-y-6">
          {/* 9. Hero KPIs & 4 FSRS Histograms */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1">
              <span className="text-[10px] font-mono uppercase text-emerald-400">
                Total Knowledge Retained
              </span>
              <p className="text-2xl font-bold font-mono text-white">
                {memoryState.estimatedKnowledgeRetained}
              </p>
              <p className="text-[11px] text-zinc-500">
                dari {memoryState.reviewedCount} kartu aktif
              </p>
            </div>
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1">
              <span className="text-[10px] font-mono uppercase text-cyan-400">
                Rata-rata Retrievability
              </span>
              <p className="text-2xl font-bold font-mono text-white">
                {memoryState.avgRetrievabilityPct}%
              </p>
              <p className="text-[11px] text-zinc-500">Peluang ingat saat ini</p>
            </div>
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1">
              <span className="text-[10px] font-mono uppercase text-violet-400">
                Rata-rata Stability
              </span>
              <p className="text-2xl font-bold font-mono text-white">
                {memoryState.avgStability}h
              </p>
              <p className="text-[11px] text-zinc-500">Durasi memori bertahan 90%</p>
            </div>
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1">
              <span className="text-[10px] font-mono uppercase text-amber-400">
                Rata-rata Difficulty
              </span>
              <p className="text-2xl font-bold font-mono text-white">
                {memoryState.avgDifficulty}/10
              </p>
              <p className="text-[11px] text-zinc-500">Skala kesulitan FSRS</p>
            </div>
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-4 space-y-1">
              <span className="text-[10px] font-mono uppercase text-zinc-400">
                Interval (Med / P95 / Maks)
              </span>
              <p className="text-lg font-bold font-mono text-white">
                {memoryState.medianDays}h / {memoryState.p95Days}h / {memoryState.maxDays}h
              </p>
              <p className="text-[11px] text-zinc-500">Sebaran kartu Review</p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {[
              {
                title: 'Histogram Interval Review',
                data: memoryState.intervalHistogram,
                color: '#10b981',
              },
              {
                title: 'Histogram Stability (FSRS S)',
                data: memoryState.stabilityHistogram,
                color: '#8b5cf6',
              },
              {
                title: 'Histogram Difficulty (FSRS D)',
                data: memoryState.difficultyHistogram,
                color: '#f59e0b',
              },
              {
                title: 'Histogram Retrievability (FSRS R)',
                data: memoryState.retrievabilityHistogram,
                color: '#38bdf8',
              },
            ].map(panel => (
              <div
                key={panel.title}
                className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-3"
              >
                <h3 className="text-sm font-bold text-white">{panel.title}</h3>
                <div className="h-52">
                  <ResponsiveContainer width="100%" height={208} minWidth={0}>
                    <BarChart data={panel.data}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                      <XAxis dataKey="label" stroke="#71717a" fontSize={11} />
                      <YAxis stroke="#71717a" fontSize={11} />
                      <Tooltip contentStyle={TOOLTIP_STYLE} />
                      <Bar dataKey="count" name="Kartu" fill={panel.color} radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            ))}
          </div>

          {/* 10. Empirical vs Predicted Forgetting Curve */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
            <div>
              <h3 className="text-sm font-bold text-white">
                Forgetting Curve: Empiris vs Prediksi FSRS
              </h3>
              <p className="text-xs text-zinc-400">
                Membandingkan tingkat ingat nyata (empiris) terhadap probabilitas prediksi model FSRS pada tiap rentang interval.
              </p>
            </div>
            <div className="h-64">
              {forgettingCurve.length > 0 ? (
                <ResponsiveContainer width="100%" height={256} minWidth={0}>
                  <LineChart data={forgettingCurve}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                    <XAxis dataKey="bucket" stroke="#71717a" fontSize={11} />
                    <YAxis domain={[0, 100]} unit="%" stroke="#71717a" fontSize={11} />
                    <Tooltip
                      contentStyle={TOOLTIP_STYLE}
                      formatter={(val: any, name: string, item: any) => [
                        `${val}% (n=${item?.payload?.sampleSize ?? 0})`,
                        name,
                      ]}
                    />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Line
                      type="monotone"
                      dataKey="empiricalRecallPct"
                      name="Empiris Nyata %"
                      stroke="#10b981"
                      strokeWidth={2.5}
                    />
                    <Line
                      type="monotone"
                      dataKey="predictedRecallPct"
                      name="Prediksi FSRS %"
                      stroke="#38bdf8"
                      strokeDasharray="5 5"
                      strokeWidth={2}
                    />
                  </LineChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-full flex items-center justify-center text-xs text-zinc-500">
                  Belum cukup log review untuk membentuk kurva lupa.
                </div>
              )}
            </div>
          </div>

          {/* Interactive Workload Simulator */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center space-x-2">
                <Sliders className="w-4 h-4 text-emerald-400" />
                <div>
                  <h3 className="text-sm font-bold text-white">Simulator Beban FSRS Interaktif</h3>
                  <p className="text-xs text-zinc-400">
                    Simulasikan dampak kartu baru/hari &amp; target retensi terhadap beban harian ke depan.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {([30, 90, 180, 365] as const).map(h => (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setSimHorizon(h)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition ${
                      simHorizon === h
                        ? 'bg-emerald-500 text-black'
                        : 'bg-zinc-900 text-zinc-400 border border-zinc-800'
                    }`}
                  >
                    {h}h
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="bg-zinc-900/50 border border-zinc-800/80 rounded-xl p-4 space-y-2">
                <div className="flex justify-between text-xs">
                  <span className="text-zinc-300">Kartu Baru / Hari</span>
                  <span className="font-mono font-bold text-emerald-400">{simNewPerDay}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={simNewPerDay}
                  onChange={e => setSimNewPerDay(parseInt(e.target.value, 10) || 0)}
                  className="w-full accent-emerald-500"
                />
              </div>

              <div className="bg-zinc-900/50 border border-zinc-800/80 rounded-xl p-4 space-y-2">
                <div className="flex justify-between text-xs">
                  <span className="text-zinc-300">Desired Retention</span>
                  <span className="font-mono font-bold text-cyan-400">
                    {Math.round(simRetention * 100)}% ({simRetention.toFixed(2)})
                  </span>
                </div>
                <input
                  type="range"
                  min={0.75}
                  max={0.96}
                  step={0.01}
                  value={simRetention}
                  onChange={e => setSimRetention(parseFloat(e.target.value) || 0.88)}
                  className="w-full accent-cyan-400"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-3">
                <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                  Rata-rata Review/Hari
                </span>
                <span className="text-lg font-bold font-mono text-white">
                  {workloadSim.avgDailyReviews}
                </span>
              </div>
              <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-3">
                <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                  Puncak Harian
                </span>
                <span className="text-lg font-bold font-mono text-amber-400">
                  {workloadSim.peakDailyReviews}
                </span>
              </div>
              <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-3">
                <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                  Estimasi Waktu/Hari
                </span>
                <span className="text-lg font-bold font-mono text-white">
                  {workloadSim.avgMinutesPerDay}m
                </span>
              </div>
              <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-3">
                <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                  Proyeksi Mature
                </span>
                <span className="text-lg font-bold font-mono text-emerald-400">
                  {workloadSim.projectedMatureCount}
                </span>
              </div>
            </div>

            <div className="h-64">
              <ResponsiveContainer width="100%" height={256} minWidth={0}>
                <BarChart data={workloadSim.series}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                  <XAxis dataKey="label" stroke="#71717a" fontSize={11} minTickGap={18} />
                  <YAxis stroke="#71717a" fontSize={11} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  <Bar dataKey="dueReviews" name="Due Reviews" stackId="sim" fill="#10b981" />
                  <Bar dataKey="newCards" name="Kartu Baru" stackId="sim" fill="#3b82f6" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Real FSRS Optimizer */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center space-x-2">
                <Wrench className="w-4 h-4 text-emerald-400" />
                <div>
                  <h3 className="text-sm font-bold text-white">
                    Optimizer Bobot FSRS-5 (Berbasis Revlog Nyata)
                  </h3>
                  <p className="text-xs text-zinc-400">
                    Mengevaluasi LogLoss &amp; RMSE dari riwayat review Anda untuk preset{' '}
                    <span className="text-zinc-200 font-semibold">{activePreset.name}</span>.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleRunOptimizer}
                className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs transition self-start sm:self-auto"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Jalankan Optimizer FSRS</span>
              </button>
            </div>

            {optResult && (
              <div className="bg-zinc-900/50 border border-zinc-800 rounded-2xl p-4 space-y-4">
                {optUsedGlobalFallback && (
                  <p className="text-xs text-amber-300 bg-amber-950/30 border border-amber-800/50 rounded-xl px-3 py-2">
                    Cakupan filter saat ini memiliki &lt;20 transisi review, sehingga evaluasi otomatis menggunakan seluruh riwayat revlog koleksi Anda.
                  </p>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-3">
                    <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                      Sampel Transisi
                    </span>
                    <span className="font-bold font-mono text-white">
                      {optResult.sampleSize}{' '}
                      <span
                        className={`text-[10px] ${
                          optResult.isHighConfidence ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      >
                        ({optResult.isHighConfidence ? 'Kepercayaan Tinggi' : 'Sampel Awal'})
                      </span>
                    </span>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-3">
                    <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                      LogLoss
                    </span>
                    <span className="font-bold font-mono text-white">
                      {optResult.currentLogLoss} →{' '}
                      <span className="text-emerald-400">{optResult.optimizedLogLoss}</span>
                    </span>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-3">
                    <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                      RMSE
                    </span>
                    <span className="font-bold font-mono text-white">
                      {optResult.currentRmse} →{' '}
                      <span className="text-emerald-400">{optResult.optimizedRmse}</span>
                    </span>
                  </div>
                  <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-3">
                    <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                      Peningkatan
                    </span>
                    <span className="font-bold font-mono text-emerald-400">
                      +{optResult.improvementPct}%
                    </span>
                  </div>
                </div>

                <p className="text-xs text-zinc-300">{optResult.message}</p>

                <div className="flex items-center justify-between flex-wrap gap-3">
                  <span className="text-[11px] text-zinc-500">
                    Aman: hanya memperbarui parameter FSRS preset untuk review mendatang (tidak mengubah due kartu lama).
                  </span>
                  <button
                    type="button"
                    disabled={optResult.sampleSize < 20 || applyingWeights}
                    onClick={handleApplyOptimizedWeights}
                    className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-white hover:bg-zinc-200 text-black font-bold text-xs transition disabled:opacity-40"
                  >
                    {applyingWeights ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Award className="w-3.5 h-3.5" />
                    )}
                    <span>Terapkan Bobot ke Preset</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: LEECHES & WEAK-POINT RADAR */}
      {subTab === 'leeches' && (
        <div className="space-y-6">
          {/* 11. Leech & Weak-Point Radar Header + 1-click Cram */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div>
              <h3 className="text-sm font-bold text-white">Radar Leech &amp; Titik Lemah</h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Deteksi kartu yang sering gagal (lapses tinggi), paling lambat dijawab, dan deck dengan retensi terendah.
              </p>
            </div>
            <button
              type="button"
              onClick={handleCramLeeches}
              disabled={weakRadar.topLeeches.length === 0}
              className="inline-flex items-center space-x-2 px-4 py-2.5 rounded-xl bg-rose-500 hover:bg-rose-400 text-white font-bold text-xs transition disabled:opacity-40 self-start sm:self-auto"
            >
              <Play className="w-3.5 h-3.5" />
              <span>Cram Leeches Sekarang</span>
            </button>
          </div>

          {/* Top Leeches List */}
          <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
            <h4 className="text-sm font-bold text-white">
              Kartu Leech Teratas ({weakRadar.topLeeches.length})
            </h4>

            {weakRadar.topLeeches.length === 0 ? (
              <p className="text-xs text-zinc-500 py-4">
                Belum ada kartu dengan lapses &gt; 0 dalam cakupan filter ini.
              </p>
            ) : (
              <div className="divide-y divide-zinc-900">
                {weakRadar.topLeeches.map(item => (
                  <div
                    key={item.card.id}
                    className="py-3.5 flex flex-col md:flex-row md:items-center md:justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <p className="text-sm font-medium text-zinc-100 truncate">
                        {item.preview}
                      </p>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-zinc-400">
                        <span className="text-zinc-300">{item.deckName}</span>
                        <span className="px-2 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-700/40">
                          {item.card.lapses} lapses
                        </span>
                        <span>D: {item.card.difficulty.toFixed(1)}</span>
                        <span>S: {item.card.stability.toFixed(1)}h</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={!item.note}
                        onClick={() => handleOpenReformulate(item)}
                        className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-700/40 text-emerald-300 font-semibold text-xs transition disabled:opacity-40"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>AI Reformulate</span>
                      </button>
                      <button
                        type="button"
                        disabled={suspendingCardId === item.card.id}
                        onClick={() => handleSuspendCard(item.card)}
                        className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-300 font-semibold text-xs transition disabled:opacity-40"
                      >
                        <PauseCircle className="w-3.5 h-3.5" />
                        <span>Suspend</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Slowest Cards */}
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-3">
              <h4 className="text-sm font-bold text-white">Kartu Paling Lambat Dijawab</h4>
              {weakRadar.slowestCards.length === 0 ? (
                <p className="text-xs text-zinc-500 py-4">
                  Butuh minimal 2 review berdurasi per kartu untuk menampilkan daftar ini.
                </p>
              ) : (
                <div className="divide-y divide-zinc-900">
                  {weakRadar.slowestCards.map(sc => (
                    <div
                      key={sc.card.id}
                      className="py-2.5 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="text-zinc-200 font-medium truncate">{sc.preview}</p>
                        <p className="text-zinc-500 text-[11px]">{sc.deckName}</p>
                      </div>
                      <div className="text-right font-mono shrink-0">
                        <span className="text-amber-400 font-bold block">{sc.avgSeconds}s</span>
                        <span className="text-zinc-500 text-[10px]">{sc.count}x review</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Weakest Decks */}
            <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-5 space-y-4">
              <h4 className="text-sm font-bold text-white">Deck dengan Retensi Terendah</h4>
              {weakRadar.weakestDecks.length === 0 ? (
                <p className="text-xs text-zinc-500 py-4">
                  Butuh minimal 3 review per deck pada rentang waktu ini.
                </p>
              ) : (
                <div className="h-60">
                  <ResponsiveContainer width="100%" height={240} minWidth={0}>
                    <BarChart data={weakRadar.weakestDecks} layout="vertical" margin={{ left: 16 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#27272a" />
                      <XAxis type="number" domain={[0, 100]} unit="%" stroke="#71717a" fontSize={11} />
                      <YAxis
                        type="category"
                        dataKey="deckName"
                        width={120}
                        stroke="#a1a1aa"
                        fontSize={11}
                      />
                      <Tooltip
                        contentStyle={TOOLTIP_STYLE}
                        formatter={(val: any, _n: string, item: any) => [
                          `${val}% (${item?.payload?.reviewCount ?? 0} review)`,
                          'True Retention',
                        ]}
                      />
                      <Bar dataKey="retentionPct" name="Retensi %" fill="#f43f5e" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* AI Reformulate Modal */}
      {leechModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-zinc-950 border border-zinc-800 rounded-2xl max-w-xl w-full p-5 sm:p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-3 border-b border-zinc-900 pb-3">
              <div>
                <h3 className="text-base font-bold text-white flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-emerald-400" />
                  <span>AI Reformulate Leech</span>
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5 truncate max-w-md">
                  {leechModal.deckName} · {leechModal.card.lapses} lapses · tipe {leechModal.kind}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLeechModal(null)}
                className="text-zinc-500 hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {leechModal.loading ? (
              <div className="py-10 flex flex-col items-center justify-center space-y-3 text-xs text-zinc-400">
                <Loader2 className="w-6 h-6 animate-spin text-emerald-400" />
                <span>Menganalisis penyebab lupa &amp; merancang mnemonik...</span>
              </div>
            ) : leechModal.error ? (
              <div className="space-y-4">
                <div className="bg-rose-950/40 border border-rose-800/60 rounded-xl p-4 text-xs text-rose-200">
                  {leechModal.error}
                </div>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setLeechModal(null)}
                    className="px-4 py-2 rounded-xl bg-zinc-900 border border-zinc-700 text-xs text-zinc-300 font-semibold"
                  >
                    Tutup
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      fetchLeechReformulation(
                        leechModal.kind,
                        leechModal.note.fields,
                        leechModal.card.lapses,
                        leechModal.supportedFields
                      )
                    }
                    className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Coba Lagi</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {leechModal.diagnosis && (
                  <div className="bg-zinc-900/70 border border-zinc-800 rounded-xl p-3.5 space-y-1">
                    <span className="text-[10px] font-mono uppercase text-rose-400">
                      Diagnosis
                    </span>
                    <p className="text-xs text-zinc-200 leading-relaxed">{leechModal.diagnosis}</p>
                  </div>
                )}

                {leechModal.suggestion && (
                  <div className="bg-emerald-950/25 border border-emerald-800/40 rounded-xl p-3.5 space-y-1">
                    <span className="text-[10px] font-mono uppercase text-emerald-400">
                      Saran Mnemonik &amp; Reformulasi
                    </span>
                    <p className="text-xs text-zinc-200 leading-relaxed">{leechModal.suggestion}</p>
                  </div>
                )}

                <div className="space-y-3">
                  <span className="text-xs font-semibold text-zinc-300 block">
                    Pratinjau &amp; Edit Field Kartu
                  </span>
                  {Object.entries(leechModal.editedFields).map(([fieldName, val]) => (
                    <div key={fieldName} className="space-y-1">
                      <label className="text-[11px] font-mono text-zinc-400">{fieldName}</label>
                      <textarea
                        rows={3}
                        value={val}
                        onChange={e => {
                          const nextVal = e.target.value;
                          setLeechModal(prev =>
                            prev
                              ? {
                                  ...prev,
                                  editedFields: { ...prev.editedFields, [fieldName]: nextVal },
                                }
                              : prev
                          );
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white outline-none focus:border-emerald-500"
                      />
                    </div>
                  ))}
                </div>

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-900">
                  <button
                    type="button"
                    onClick={() => setLeechModal(null)}
                    className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs text-zinc-300 font-semibold"
                  >
                    Batal
                  </button>
                  <button
                    type="button"
                    disabled={leechModal.saving}
                    onClick={handleSaveReformulatedNote}
                    className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs disabled:opacity-40"
                  >
                    {leechModal.saving ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    )}
                    <span>Terapkan ke Kartu</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
