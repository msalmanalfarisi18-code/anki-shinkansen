import React from 'react';
import { Cloud, CloudOff, RefreshCw, AlertTriangle, LogIn, CheckCircle2 } from 'lucide-react';
import type { SyncStateSummary } from '../../types/anki';

interface SyncStatusBadgeProps {
  isGuest: boolean;
  syncState: SyncStateSummary;
  onSyncNow: () => void;
  onRetryConnection: () => void;
  onOpenAuth: () => void;
}

function formatTimeShort(ts: number | null): string {
  if (!ts) return 'belum pernah';
  return new Date(ts).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
}

export default function SyncStatusBadge({
  isGuest,
  syncState,
  onSyncNow,
  onRetryConnection,
  onOpenAuth,
}: SyncStatusBadgeProps) {
  if (isGuest && !syncState.activeUid) {
    return (
      <button
        onClick={onOpenAuth}
        className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700/80 transition"
        title="Mode Lokal — Masuk dengan Google untuk sinkronisasi multi-perangkat"
      >
        <LogIn className="w-3.5 h-3.5 text-emerald-400" />
        <span className="hidden sm:inline">Masuk & Sinkron</span>
      </button>
    );
  }

  if (syncState.status === 'syncing') {
    return (
      <div
        className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-cyan-950/50 text-cyan-300 border border-cyan-800/60"
        title="Sedang menyinkronkan perubahan delta..."
      >
        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
        <span className="hidden sm:inline">Menyinkronkan...</span>
      </div>
    );
  }

  if (syncState.status === 'quota_limited') {
    return (
      <button
        onClick={onRetryConnection}
        className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-rose-950/50 hover:bg-rose-900/50 text-rose-300 border border-rose-800/60 transition"
        title={syncState.lastError || 'Kuota cloud terbatas. Data lokal tetap aman. Klik untuk coba lagi.'}
      >
        <AlertTriangle className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">Sinkron Tertunda</span>
      </button>
    );
  }

  if (syncState.status === 'offline') {
    return (
      <button
        onClick={onRetryConnection}
        className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-zinc-900 hover:bg-zinc-800 text-zinc-400 border border-zinc-700/70 transition"
        title="Offline — Semua perubahan tersimpan lokal di perangkat. Klik untuk coba lagi."
      >
        <CloudOff className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">
          Offline{syncState.pendingCount > 0 ? ` (${syncState.pendingCount})` : ''}
        </span>
      </button>
    );
  }

  if (syncState.status === 'error') {
    return (
      <button
        onClick={onRetryConnection}
        className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-amber-950/50 hover:bg-amber-900/50 text-amber-300 border border-amber-800/60 transition"
        title={syncState.lastError || 'Gagal sinkronisasi. Klik untuk mencoba ulang.'}
      >
        <AlertTriangle className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">Coba Sinkron</span>
      </button>
    );
  }

  if (syncState.pendingCount > 0) {
    return (
      <button
        onClick={onSyncNow}
        className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-amber-950/40 hover:bg-amber-900/40 text-amber-200 border border-amber-700/50 transition"
        title={`${syncState.pendingCount} perubahan lokal belum diunggah. Klik untuk sinkron sekarang.`}
      >
        <span className="w-2 h-2 rounded-full bg-amber-400" />
        <span className="hidden sm:inline">{syncState.pendingCount} tertunda</span>
      </button>
    );
  }

  return (
    <button
      onClick={onSyncNow}
      className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-emerald-950/40 hover:bg-emerald-900/40 text-emerald-300 border border-emerald-800/50 transition"
      title={`Tersinkron pukul ${formatTimeShort(syncState.lastSyncedAt)}. Klik untuk sinkron ulang.`}
    >
      {syncState.lastSyncedAt ? (
        <CheckCircle2 className="w-3.5 h-3.5" />
      ) : (
        <Cloud className="w-3.5 h-3.5" />
      )}
      <span className="hidden sm:inline">Tersinkron</span>
    </button>
  );
}
