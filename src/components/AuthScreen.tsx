import React, { useEffect, useState } from 'react';
import { Sparkles, Key, Loader2, ArrowLeft } from 'lucide-react';
import {
  auth,
  googleProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
} from '../lib/firebase';
import { motion } from 'motion/react';

interface AuthScreenProps {
  onGuestLogin: () => void;
  onBack?: () => void;
}

export default function AuthScreen({ onGuestLogin, onBack }: AuthScreenProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getRedirectResult(auth).catch((err: any) => {
      if (!active) return;
      if (err?.code && err.code !== 'auth/null-user') {
        setError(err.message || 'Gagal menyelesaikan login Google.');
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const handleGoogleLogin = async () => {
    try {
      setLoading(true);
      setError(null);
      await signInWithPopup(auth, googleProvider);
    } catch (err: any) {
      if (
        err?.code === 'auth/popup-blocked' ||
        err?.code === 'auth/operation-not-supported-in-this-environment'
      ) {
        try {
          await signInWithRedirect(auth, googleProvider);
          return;
        } catch (redirectErr: any) {
          setError(redirectErr?.message || 'Gagal mengalihkan ke halaman login Google.');
        }
      } else if (err?.code === 'auth/popup-closed-by-user') {
        setError('Login dibatalkan.');
      } else {
        setError(err?.message || 'Gagal login. Silakan coba lagi.');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-200 flex flex-col items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0, y: 18 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-md bg-zinc-950/90 border border-zinc-800 rounded-3xl p-8 space-y-7 shadow-2xl backdrop-blur-xl relative overflow-hidden"
      >
        <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-emerald-500 via-cyan-500 to-indigo-500 opacity-70" />

        {onBack && (
          <button
            onClick={onBack}
            className="inline-flex items-center space-x-1.5 text-xs text-zinc-400 hover:text-white transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Kembali ke Aplikasi</span>
          </button>
        )}

        <div className="text-center space-y-2">
          <div className="w-16 h-16 bg-zinc-900 border border-zinc-800 rounded-2xl mx-auto flex items-center justify-center shadow-lg mb-4">
            <Sparkles className="w-8 h-8 text-emerald-400" />
          </div>
          <h1 className="text-3xl font-black tracking-tight text-white">Anki Shinkansen</h1>
          <p className="text-zinc-400 text-sm leading-relaxed">
            Flashcard universal berbasis FSRS-5, konversi dokumen/foto (Doc2Anki), dan sinkronisasi multi-perangkat.
          </p>
        </div>

        {error && (
          <div className="p-3 bg-rose-950/40 border border-rose-900/60 rounded-xl text-rose-300 text-xs text-center">
            {error}
          </div>
        )}

        <div className="space-y-3">
          <button
            onClick={handleGoogleLogin}
            disabled={loading}
            className="w-full flex items-center justify-center space-x-3 bg-white hover:bg-zinc-100 text-black px-6 py-3.5 rounded-2xl font-bold transition shadow-lg disabled:opacity-50"
          >
            {loading ? (
              <Loader2 className="w-5 h-5 animate-spin" />
            ) : (
              <>
                <svg className="w-5 h-5" viewBox="0 0 24 24">
                  <path
                    fill="currentColor"
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                  />
                </svg>
                <span>Lanjutkan dengan Google</span>
              </>
            )}
          </button>

          <button
            onClick={onGuestLogin}
            disabled={loading}
            className="w-full flex items-center justify-center space-x-2 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 px-6 py-3.5 rounded-2xl font-semibold border border-zinc-800 transition disabled:opacity-50"
          >
            <Key className="w-4 h-4" />
            <span>Lanjut Mode Lokal (Offline)</span>
          </button>
        </div>

        <p className="text-[11px] text-zinc-500 text-center leading-relaxed">
          Data lokal tersimpan aman di IndexedDB perangkat Anda. Saat masuk dengan Google, progres akan digabung dan disinkronkan secara delta agar hemat kuota.
        </p>
      </motion.div>
    </div>
  );
}
