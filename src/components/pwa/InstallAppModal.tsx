import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  Share,
  Smartphone,
  X,
} from 'lucide-react';

interface InstallAppModalProps {
  deferredPrompt: any;
  onTriggerNativeInstall: () => Promise<void>;
  onClose: () => void;
}

export default function InstallAppModal({
  deferredPrompt,
  onTriggerNativeInstall,
  onClose,
}: InstallAppModalProps) {
  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isInAppBrowser = /FBAN|FBAV|Instagram|Line|MicroMessenger|WhatsApp|Telegram|\bwv\)/i.test(
    ua
  );
  const isIos = /iPad|iPhone|iPod/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const currentUrl =
    typeof window !== 'undefined' ? window.location.origin : 'https://anki-shinkansen.vercel.app';

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(currentUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      alert(`Salin alamat ini: ${currentUrl}`);
    }
  };

  const handleResetPwaCache = async () => {
    setRefreshing(true);
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
    } finally {
      window.location.reload();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-3xl p-6 space-y-5 shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center space-x-3">
            <img
              src="/icon-192.png"
              alt="Anki Shinkansen"
              className="w-11 h-11 rounded-2xl border border-emerald-700/40"
            />
            <div>
              <h3 className="text-base font-bold text-white">Install Anki Shinkansen</h3>
              <p className="text-xs text-zinc-400">Jalan offline penuh · layar penuh seperti aplikasi</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-zinc-500 hover:text-white hover:bg-zinc-900"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {deferredPrompt ? (
          <button
            onClick={async () => {
              await onTriggerNativeInstall();
              onClose();
            }}
            className="w-full py-3.5 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-sm inline-flex items-center justify-center space-x-2 transition shadow-lg"
          >
            <Download className="w-4 h-4" />
            <span>Install Sekarang</span>
          </button>
        ) : isInAppBrowser ? (
          <div className="space-y-3 bg-amber-950/30 border border-amber-800/50 rounded-2xl p-4 text-xs text-amber-200 leading-relaxed">
            <div className="flex items-center space-x-2 font-bold text-amber-300">
              <ExternalLink className="w-4 h-4 shrink-0" />
              <span>Anda sedang di Browser Dalam Aplikasi</span>
            </div>
            <p>
              Browser bawaan WhatsApp/Telegram/Instagram tidak mendukung instalasi aplikasi.
              Ketuk menu <strong>⋮</strong> atau <strong>•••</strong> di pojok atas lalu pilih{' '}
              <strong>Buka di Chrome / Safari</strong>.
            </p>
            <button
              onClick={handleCopyUrl}
              className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-bold inline-flex items-center justify-center space-x-1.5 transition"
            >
              {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              <span>{copied ? 'Link Tersalin!' : `Salin Link (${currentUrl})`}</span>
            </button>
          </div>
        ) : isIos ? (
          <div className="space-y-3 bg-zinc-900/70 border border-zinc-800 rounded-2xl p-4 text-xs text-zinc-200 leading-relaxed">
            <div className="flex items-center space-x-2 font-bold text-white">
              <Share className="w-4 h-4 text-cyan-400" />
              <span>Cara Install di iPhone / iPad (Safari)</span>
            </div>
            <ol className="list-decimal list-inside space-y-1.5 text-zinc-300">
              <li>Pastikan membuka link ini di browser <strong>Safari</strong> (bukan Chrome).</li>
              <li>Ketuk tombol <strong>Share (ikon kotak dengan panah ke atas)</strong>.</li>
              <li>Gulir ke bawah lalu ketuk <strong>Tambahkan ke Layar Utama (Add to Home Screen)</strong>.</li>
              <li>Ketuk <strong>Tambah (Add)</strong> di pojok kanan atas.</li>
            </ol>
          </div>
        ) : (
          <div className="space-y-3 bg-zinc-900/70 border border-zinc-800 rounded-2xl p-4 text-xs text-zinc-200 leading-relaxed">
            <div className="flex items-center space-x-2 font-bold text-white">
              <Smartphone className="w-4 h-4 text-emerald-400" />
              <span>
                {isAndroid ? 'Cara Install di Android (Chrome)' : 'Cara Install di Desktop (Chrome / Edge)'}
              </span>
            </div>
            <ol className="list-decimal list-inside space-y-1.5 text-zinc-300">
              <li>Ketuk menu <strong>⋮ (titik tiga)</strong> di pojok kanan atas browser.</li>
              <li>
                {isAndroid ? (
                  <>
                    Pilih <strong>Tambahkan ke layar utama</strong> atau <strong>Instal aplikasi</strong>.
                  </>
                ) : (
                  <>
                    Pilih <strong>Transmisikan, simpan, dan bagikan</strong> →{' '}
                    <strong>Instal halaman sebagai aplikasi...</strong>.
                  </>
                )}
              </li>
              <li>Konfirmasi dengan mengetuk <strong>Instal</strong>.</li>
            </ol>
          </div>
        )}

        <div className="flex items-center justify-between pt-1 border-t border-zinc-900 text-[11px]">
          <button
            onClick={handleResetPwaCache}
            disabled={refreshing}
            className="inline-flex items-center space-x-1.5 text-zinc-400 hover:text-emerald-400 transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{refreshing ? 'Menyegarkan...' : 'Segarkan Cache PWA'}</span>
          </button>
          <button
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-200 font-semibold"
          >
            Tutup
          </button>
        </div>
      </div>
    </div>
  );
}
