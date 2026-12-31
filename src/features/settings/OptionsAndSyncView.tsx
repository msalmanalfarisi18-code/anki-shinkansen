import React, { useEffect, useState } from 'react';
import {
  Award,
  CheckCircle2,
  Cloud,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Wrench,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import { DEFAULT_FSRS_PARAMS } from '../../db/defaults';
import { resetLocalDatabaseToStarter, savePreset } from '../../db/repository';
import type { MigrationResult } from '../../db/migrator';
import { optimizeFsrsFromRevlog, type FsrsOptimizationResult } from '../../engine/fsrsLab';
import type { DeckPreset, RevlogEntry, SyncStateSummary } from '../../types/anki';

interface OptionsAndSyncViewProps {
  presets: DeckPreset[];
  revlog: RevlogEntry[];
  user: User | null;
  isGuest: boolean;
  syncState: SyncStateSummary;
  migrationInfo: MigrationResult | null;
  onSyncNow: () => void;
  onRetryConnection: () => void;
  onOpenAuth: () => void;
}

export default function OptionsAndSyncView({
  presets,
  revlog,
  user,
  isGuest,
  syncState,
  migrationInfo,
  onSyncNow,
  onRetryConnection,
  onOpenAuth,
}: OptionsAndSyncViewProps) {
  const activePreset =
    presets.find(p => p.id === 'preset-default' && !p.deletedAt) ||
    presets.find(p => !p.deletedAt);
  const [form, setForm] = useState<DeckPreset | null>(activePreset || null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [optResult, setOptResult] = useState<FsrsOptimizationResult | null>(null);
  const [applyingOpt, setApplyingOpt] = useState(false);

  useEffect(() => {
    if (activePreset && (!form || form.id !== activePreset.id)) {
      setForm(activePreset);
    }
  }, [activePreset, form]);

  const handleSavePreset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    await savePreset(form);
    setSavedNotice('Preset tersimpan. Jadwal kartu yang sudah ada tidak diacak ulang (FSRS safe).');
    setTimeout(() => setSavedNotice(null), 3500);
  };

  const handleRunOptimizer = () => {
    if (!form) return;
    const result = optimizeFsrsFromRevlog(revlog, form);
    setOptResult(result);
  };

  const handleApplyOptimizedWeights = async () => {
    if (!form || !optResult || optResult.sampleSize < 20) return;
    setApplyingOpt(true);
    try {
      const updatedPreset: DeckPreset = {
        ...form,
        fsrsParameters: optResult.optimizedWeights,
      };
      const saved = await savePreset(updatedPreset);
      setForm(saved);
      setSavedNotice(
        'Bobot FSRS-5 hasil optimasi diterapkan ke preset. Jadwal jatuh tempo kartu yang sudah ada TIDAK diacak ulang.'
      );
      setTimeout(() => setSavedNotice(null), 4500);
    } finally {
      setApplyingOpt(false);
    }
  };

  const handleResetDefaultWeights = () => {
    if (!form) return;
    setForm({ ...form, fsrsParameters: [...DEFAULT_FSRS_PARAMS] });
    setSavedNotice('Bobot FSRS dikembalikan ke default FSRS-5 di form. Klik Simpan Preset untuk menyimpan.');
    setTimeout(() => setSavedNotice(null), 3500);
  };

  const handleResetLocal = async () => {
    if (
      !confirm(
        'Reset database lokal IndexedDB kembali ke deck contoh awal? Data cloud Anda tidak akan dihapus otomatis kecuali Anda sinkronisasi ulang.'
      )
    ) {
      return;
    }
    await resetLocalDatabaseToStarter();
    setSavedNotice('Database lokal berhasil direset ke data awal.');
    setTimeout(() => setSavedNotice(null), 3500);
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h2 className="text-2xl font-bold text-white tracking-tight">Opsi Preset &amp; Sinkronisasi Akun</h2>
        <p className="text-xs text-zinc-400 mt-1">
          Pengaturan scheduler FSRS-5 aman: menyimpan preset tidak pernah mengubah jatuh tempo kartu lama secara mendadak.
        </p>
      </div>

      {migrationInfo?.migrated && (
        <div className="bg-emerald-950/30 border border-emerald-800/50 rounded-2xl p-4 flex items-start space-x-3 text-xs text-emerald-200">
          <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">Migrasi Data Lama Berhasil!</p>
            <p className="text-emerald-300/80 mt-0.5">
              {migrationInfo.decksCount} deck, {migrationInfo.cardsCount} kartu, dan {migrationInfo.historyCount} riwayat review dari penyimpanan lama telah dipindahkan ke IndexedDB v2 tanpa kehilangan jadwal FSRS.
            </p>
          </div>
        </div>
      )}

      {/* Account & Sync Diagnostics */}
      <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-6 space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-emerald-400">
              <Cloud className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Status Akun &amp; Delta Sync Firebase</h3>
              <p className="text-xs text-zinc-400">
                {user ? `Masuk sebagai ${user.email || user.displayName || user.uid}` : 'Mode Lokal (Offline)'}
              </p>
            </div>
          </div>

          {user ? (
            <div className="flex items-center gap-2">
              <button
                onClick={onSyncNow}
                disabled={syncState.status === 'syncing'}
                className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs transition disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncState.status === 'syncing' ? 'animate-spin' : ''}`} />
                <span>Sinkronkan Sekarang</span>
              </button>
              <button
                onClick={onRetryConnection}
                className="px-3.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 font-semibold text-xs transition"
              >
                Hubungkan Ulang Cloud
              </button>
            </div>
          ) : (
            <button
              onClick={onOpenAuth}
              className="px-4 py-2 rounded-xl bg-white hover:bg-zinc-200 text-black font-bold text-xs transition"
            >
              Masuk dengan Google
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div className="bg-zinc-900/60 border border-zinc-800/80 rounded-xl p-3">
            <span className="text-zinc-500 block font-mono text-[10px] uppercase">Status</span>
            <span className="font-bold text-zinc-100 mt-1 block">{syncState.status}</span>
          </div>
          <div className="bg-zinc-900/60 border border-zinc-800/80 rounded-xl p-3">
            <span className="text-zinc-500 block font-mono text-[10px] uppercase">Antrean Tertunda</span>
            <span className="font-bold text-zinc-100 mt-1 block font-mono">{syncState.pendingCount} item</span>
          </div>
          <div className="bg-zinc-900/60 border border-zinc-800/80 rounded-xl p-3">
            <span className="text-zinc-500 block font-mono text-[10px] uppercase">Terakhir Sinkron</span>
            <span className="font-bold text-zinc-100 mt-1 block font-mono">
              {syncState.lastSyncedAt
                ? new Date(syncState.lastSyncedAt).toLocaleTimeString('id-ID')
                : 'Belum pernah'}
            </span>
          </div>
          <div className="bg-zinc-900/60 border border-zinc-800/80 rounded-xl p-3">
            <span className="text-zinc-500 block font-mono text-[10px] uppercase">Mode</span>
            <span className="font-bold text-zinc-100 mt-1 block">
              {isGuest && !user ? 'Guest Lokal' : 'Cloud Delta'}
            </span>
          </div>
        </div>

        {syncState.lastError && (
          <div className="text-xs text-amber-300 bg-amber-950/30 border border-amber-800/50 rounded-xl px-3.5 py-2.5">
            {syncState.lastError}
          </div>
        )}
      </div>

      {/* Preset Form */}
      {form && (
        <form onSubmit={handleSavePreset} className="bg-zinc-950 border border-zinc-900 rounded-2xl p-6 space-y-5">
          <div className="flex items-center justify-between border-b border-zinc-900 pb-3">
            <h3 className="text-base font-bold text-white">Preset: {form.name}</h3>
            <span className="text-[11px] font-mono text-emerald-400">FSRS-5 Engine (ts-fsrs)</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs text-zinc-400">
                Desired Retention ({Math.round(form.desiredRetention * 100)}%)
              </label>
              <input
                type="number"
                step="0.01"
                min="0.70"
                max="0.97"
                value={form.desiredRetention}
                onChange={e =>
                  setForm({ ...form, desiredRetention: parseFloat(e.target.value) || 0.88 })
                }
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white font-mono outline-none focus:border-emerald-500"
              />
              <p className="text-[11px] text-zinc-500">Rekomendasi: 0.87–0.90 (0.88 menghemat ~20% review).</p>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Urutan Review (Review Sort Order)</label>
              <select
                value={form.reviewSortOrder}
                onChange={e =>
                  setForm({
                    ...form,
                    reviewSortOrder: e.target.value as DeckPreset['reviewSortOrder'],
                  })
                }
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              >
                <option value="retrievabilityDescending">Retrievability Tertinggi (Terbaik untuk Backlog)</option>
                <option value="retrievabilityAscending">Retrievability Terendah</option>
                <option value="due">Paling Lama Jatuh Tempo</option>
                <option value="intervalAscending">Interval Terpendek</option>
                <option value="random">Acak</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Batas Kartu Baru / Hari</label>
              <input
                type="number"
                min="0"
                max="9999"
                value={form.newCardsPerDay}
                onChange={e =>
                  setForm({ ...form, newCardsPerDay: parseInt(e.target.value, 10) || 0 })
                }
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white font-mono outline-none focus:border-emerald-500"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Maksimal Review / Hari</label>
              <input
                type="number"
                min="0"
                max="9999"
                value={form.maxReviewsPerDay}
                onChange={e =>
                  setForm({ ...form, maxReviewsPerDay: parseInt(e.target.value, 10) || 0 })
                }
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white font-mono outline-none focus:border-emerald-500"
              />
              <p className="text-[11px] text-zinc-500">Disarankan 9999 agar parent deck mengurutkan semua subdeck secara adil.</p>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Learning Steps</label>
              <input
                type="text"
                value={form.learningSteps}
                onChange={e => setForm({ ...form, learningSteps: e.target.value })}
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white font-mono outline-none focus:border-emerald-500"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Relearning Steps</label>
              <input
                type="text"
                value={form.relearningSteps}
                onChange={e => setForm({ ...form, relearningSteps: e.target.value })}
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white font-mono outline-none focus:border-emerald-500"
              />
              <p className="text-[11px] text-zinc-500">Satu step pendek seperti <code>10m</code> mencegah klik FSRS berulang.</p>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Batas Leech (Lapses)</label>
              <input
                type="number"
                min="1"
                value={form.leechThreshold}
                onChange={e =>
                  setForm({ ...form, leechThreshold: parseInt(e.target.value, 10) || 8 })
                }
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white font-mono outline-none focus:border-emerald-500"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Aksi Leech</label>
              <select
                value={form.leechAction}
                onChange={e =>
                  setForm({ ...form, leechAction: e.target.value as 'tag' | 'suspend' })
                }
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white outline-none focus:border-emerald-500"
              >
                <option value="tag">Tandai Saja (Tag Only)</option>
                <option value="suspend">Auto-Suspend</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-zinc-400">Jam Rollover Hari Baru (0–23)</label>
              <input
                type="number"
                min="0"
                max="23"
                value={form.rolloverHour}
                onChange={e =>
                  setForm({ ...form, rolloverHour: parseInt(e.target.value, 10) || 4 })
                }
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white font-mono outline-none focus:border-emerald-500"
              />
            </div>

            <div className="flex items-center space-x-3 pt-5">
              <input
                id="disableLimits"
                type="checkbox"
                checked={form.disableDailyLimits}
                onChange={e => setForm({ ...form, disableDailyLimits: e.target.checked })}
                className="w-4 h-4 accent-emerald-500"
              />
              <label htmlFor="disableLimits" className="text-xs text-zinc-300">
                Tanpa batasan harian (Unlimited)
              </label>
            </div>
          </div>

          {savedNotice && (
            <div className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-800/50 rounded-xl px-3.5 py-2.5">
              {savedNotice}
            </div>
          )}

          <div className="flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={handleResetLocal}
              className="inline-flex items-center space-x-1.5 text-xs text-rose-400 hover:text-rose-300 font-semibold"
            >
              <ShieldAlert className="w-4 h-4" />
              <span>Reset Lokal ke Data Awal</span>
            </button>
            <button
              type="submit"
              className="inline-flex items-center space-x-1.5 px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs transition"
            >
              <Save className="w-4 h-4" />
              <span>Simpan Preset</span>
            </button>
          </div>
        </form>
      )}

      {/* FSRS-5 Optimizer (Berbasis Revlog Nyata) */}
      {form && (
        <div className="bg-zinc-950 border border-zinc-900 rounded-2xl p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-zinc-900 pb-4">
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-emerald-400">
                <Wrench className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">
                  FSRS-5 Optimizer (Berbasis Revlog Nyata)
                </h3>
                <p className="text-xs text-zinc-400">
                  Evaluasi &amp; optimalkan bobot FSRS dari {revlog.length} log review tanpa mengacak jatuh tempo kartu lama.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={handleResetDefaultWeights}
                className="inline-flex items-center space-x-1.5 px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-300 font-semibold text-xs transition"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset Bobot Default FSRS-5</span>
              </button>
              <button
                type="button"
                onClick={handleRunOptimizer}
                className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs transition"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Analisis &amp; Optimasi Bobot FSRS</span>
              </button>
            </div>
          </div>

          {optResult && (
            <div className="bg-zinc-900/50 border border-zinc-800 rounded-2xl p-4 space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="bg-zinc-950 border border-zinc-800 rounded-xl p-3">
                  <span className="text-zinc-500 block font-mono text-[10px] uppercase">
                    Transisi Review
                  </span>
                  <span className="font-bold font-mono text-white">
                    {optResult.sampleSize}{' '}
                    <span
                      className={`text-[10px] ${
                        optResult.isHighConfidence ? 'text-emerald-400' : 'text-amber-400'
                      }`}
                    >
                      ({optResult.isHighConfidence ? 'High Confidence' : 'Awal'})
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
                <span className="text-[11px] text-zinc-500 font-mono">
                  Parameter aktif ({form.fsrsParameters.length} bobot): [
                  {form.fsrsParameters.slice(0, 4).map(w => w.toFixed(2)).join(', ')}, ...]
                </span>
                <button
                  type="button"
                  disabled={optResult.sampleSize < 20 || applyingOpt}
                  onClick={handleApplyOptimizedWeights}
                  className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-white hover:bg-zinc-200 text-black font-bold text-xs transition disabled:opacity-40"
                >
                  <Award className="w-3.5 h-3.5" />
                  <span>Terapkan Bobot ke Preset</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
