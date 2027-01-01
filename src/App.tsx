import React, { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  BarChart2,
  Download,
  FilePlus2,
  Layers,
  Loader2,
  LogOut,
  Search,
  Settings,
  Sparkles,
} from 'lucide-react';
import { ankiDb } from './db/database';
import { useAnkiSync } from './hooks/useAnkiSync';
import AuthScreen from './components/AuthScreen';
import InstallAppModal from './components/pwa/InstallAppModal';
import SyncStatusBadge from './components/sync/SyncStatusBadge';
import DeckListView from './features/decks/DeckListView';
import AnkiReviewer, { type FilteredStudyConfig } from './features/review/AnkiReviewer';
import AnkiBrowserView from './features/browser/AnkiBrowserView';
import Doc2AnkiStudio from './features/ingest/Doc2AnkiStudio';
import AnkiStatsDashboard from './features/stats/AnkiStatsDashboard';
import OptionsAndSyncView from './features/settings/OptionsAndSyncView';

type TabKey = 'decks' | 'doc2anki' | 'browse' | 'stats' | 'options';

const NAV_ITEMS: Array<{ id: TabKey; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'decks', label: 'Decks', icon: Layers },
  { id: 'doc2anki', label: 'Doc2Anki', icon: FilePlus2 },
  { id: 'browse', label: 'Browse', icon: Search },
  { id: 'stats', label: 'Stats', icon: BarChart2 },
  { id: 'options', label: 'Options', icon: Settings },
];

export default function App() {
  const {
    user,
    isGuest,
    isAuthLoading,
    isReady,
    migrationInfo,
    syncState,
    syncNow,
    retryConnection,
    performLogout,
    enterGuestMode,
  } = useAnkiSync();

  const [activeTab, setActiveTab] = useState<TabKey>('decks');
  const [studyingDeckId, setStudyingDeckId] = useState<string | null>(null);
  const [filteredStudy, setFilteredStudy] = useState<FilteredStudyConfig | null>(null);
  const [showAuthOverlay, setShowAuthOverlay] = useState(false);
  const [showInstallModal, setShowInstallModal] = useState(false);
  const [installPromptEvent, setInstallPromptEvent] = useState<any>(() =>
    typeof window !== 'undefined' ? (window as any).__deferredInstallPrompt || null : null
  );
  const [isStandalone, setIsStandalone] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return (
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (window.navigator as any).standalone === true
    );
  });

  useEffect(() => {
    const syncPrompt = () => {
      if ((window as any).__deferredInstallPrompt) {
        setInstallPromptEvent((window as any).__deferredInstallPrompt);
      }
    };
    const onBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      (window as any).__deferredInstallPrompt = e;
      setInstallPromptEvent(e);
    };
    const onAppInstalled = () => {
      (window as any).__deferredInstallPrompt = null;
      setInstallPromptEvent(null);
      setIsStandalone(true);
      setShowInstallModal(false);
    };
    const mq = window.matchMedia?.('(display-mode: standalone)');
    const onModeChange = (e: MediaQueryListEvent) => setIsStandalone(e.matches);

    syncPrompt();
    window.addEventListener('pwa-install-ready', syncPrompt);
    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);
    mq?.addEventListener?.('change', onModeChange);
    return () => {
      window.removeEventListener('pwa-install-ready', syncPrompt);
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      mq?.removeEventListener?.('change', onModeChange);
    };
  }, []);

  const handleTriggerNativeInstall = async () => {
    if (!installPromptEvent) return;
    await installPromptEvent.prompt();
    try {
      const choice = await installPromptEvent.userChoice;
      if (choice?.outcome === 'accepted') {
        (window as any).__deferredInstallPrompt = null;
        setInstallPromptEvent(null);
      }
    } catch {}
  };

  const handleInstallClick = () => {
    if (installPromptEvent) {
      handleTriggerNativeInstall();
    } else {
      setShowInstallModal(true);
    }
  };

  const decks = useLiveQuery(() => ankiDb.decks.toArray(), [], []);
  const cards = useLiveQuery(() => ankiDb.cards.toArray(), [], []);
  const notes = useLiveQuery(() => ankiDb.notes.toArray(), [], []);
  const noteTypes = useLiveQuery(() => ankiDb.noteTypes.toArray(), [], []);
  const presets = useLiveQuery(() => ankiDb.presets.toArray(), [], []);
  const revlog = useLiveQuery(() => ankiDb.revlog.toArray(), [], []);

  if (!isReady || isAuthLoading) {
    return (
      <div className="min-h-screen bg-[#09090b] text-zinc-300 flex flex-col items-center justify-center space-y-3">
        <Loader2 className="w-7 h-7 animate-spin text-emerald-400" />
        <p className="text-xs font-mono text-zinc-500">Menyiapkan IndexedDB &amp; FSRS-5...</p>
      </div>
    );
  }

  if (showAuthOverlay && !user) {
    return (
      <AuthScreen
        onGuestLogin={() => {
          enterGuestMode();
          setShowAuthOverlay(false);
        }}
        onBack={() => setShowAuthOverlay(false)}
      />
    );
  }

  if (!user && !isGuest) {
    return <AuthScreen onGuestLogin={enterGuestMode} />;
  }

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-100 flex flex-col">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-40 border-b border-zinc-900 bg-[#09090b]/90 backdrop-blur-xl">
        <div className="max-w-6xl mx-auto px-4 h-16 flex items-center justify-between gap-3">
          {/* Brand */}
          <button
            onClick={() => {
              setStudyingDeckId(null);
              setFilteredStudy(null);
              setActiveTab('decks');
            }}
            className="flex items-center space-x-2.5 shrink-0"
          >
            <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-700/40 flex items-center justify-center">
              <Sparkles className="w-4 h-4 text-emerald-400" />
            </div>
            <div className="text-left leading-none">
              <span className="font-black tracking-tight text-sm text-white block">
                ANKI SHINKANSEN
              </span>
              <span className="text-[10px] font-mono text-zinc-500">v2.0 · FSRS-5</span>
            </div>
          </button>

          {/* Main Navigation */}
          <nav className="hidden md:flex items-center space-x-1 bg-zinc-950 border border-zinc-900 p-1 rounded-xl">
            {NAV_ITEMS.map(item => {
              const Icon = item.icon;
              const isActive = !studyingDeckId && !filteredStudy && activeTab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => {
                    setStudyingDeckId(null);
                    setFilteredStudy(null);
                    setActiveTab(item.id);
                  }}
                  className={`inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition ${
                    isActive
                      ? 'bg-zinc-800 text-white shadow'
                      : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Right Controls */}
          <div className="flex items-center space-x-2 shrink-0">
            {!isStandalone && (
              <button
                onClick={handleInstallClick}
                className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-black transition shadow"
                title="Install Anki Shinkansen sebagai aplikasi di perangkat ini"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Install</span>
              </button>
            )}
            <SyncStatusBadge
              isGuest={isGuest}
              syncState={syncState}
              onSyncNow={syncNow}
              onRetryConnection={retryConnection}
              onOpenAuth={() => setShowAuthOverlay(true)}
            />
            {user && (
              <button
                onClick={performLogout}
                className="p-2 rounded-full bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-white transition"
                title={`Keluar (${user.email || 'Akun'})`}
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Mobile Bottom Nav inside header */}
        <div className="md:hidden flex items-center justify-around border-t border-zinc-900 px-2 py-1.5">
          {NAV_ITEMS.map(item => {
            const Icon = item.icon;
            const isActive = !studyingDeckId && !filteredStudy && activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => {
                  setStudyingDeckId(null);
                  setFilteredStudy(null);
                  setActiveTab(item.id);
                }}
                className={`flex flex-col items-center space-y-0.5 px-2.5 py-1 rounded-lg text-[10px] font-semibold transition ${
                  isActive ? 'text-emerald-400 bg-zinc-900' : 'text-zinc-500'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 py-6 sm:py-8">
        {studyingDeckId || filteredStudy ? (
          <AnkiReviewer
            deckId={studyingDeckId}
            filteredConfig={filteredStudy}
            decks={decks}
            cards={cards}
            notes={notes}
            noteTypes={noteTypes}
            presets={presets}
            revlog={revlog}
            onClose={() => {
              setStudyingDeckId(null);
              setFilteredStudy(null);
            }}
          />
        ) : activeTab === 'decks' ? (
          <DeckListView
            decks={decks}
            cards={cards}
            notes={notes}
            noteTypes={noteTypes}
            presets={presets}
            revlog={revlog}
            onStartStudy={deckId => {
              setFilteredStudy(null);
              setStudyingDeckId(deckId);
            }}
            onStartFilteredStudy={cfg => {
              setStudyingDeckId(null);
              setFilteredStudy(cfg);
            }}
          />
        ) : activeTab === 'doc2anki' ? (
          <Doc2AnkiStudio decks={decks} notes={notes} cards={cards} noteTypes={noteTypes} />
        ) : activeTab === 'browse' ? (
          <AnkiBrowserView
            decks={decks}
            notes={notes}
            cards={cards}
            noteTypes={noteTypes}
            revlog={revlog}
          />
        ) : activeTab === 'stats' ? (
          <AnkiStatsDashboard
            decks={decks}
            cards={cards}
            notes={notes}
            noteTypes={noteTypes}
            presets={presets}
            revlog={revlog}
            onStartFilteredStudy={cfg => {
              setStudyingDeckId(null);
              setFilteredStudy(cfg);
            }}
          />
        ) : (
          <OptionsAndSyncView
            presets={presets}
            revlog={revlog}
            user={user}
            isGuest={isGuest}
            syncState={syncState}
            migrationInfo={migrationInfo}
            onSyncNow={syncNow}
            onRetryConnection={retryConnection}
            onOpenAuth={() => setShowAuthOverlay(true)}
          />
        )}
      </main>

      {showInstallModal && (
        <InstallAppModal
          deferredPrompt={installPromptEvent}
          onTriggerNativeInstall={handleTriggerNativeInstall}
          onClose={() => setShowInstallModal(false)}
        />
      )}
    </div>
  );
}
