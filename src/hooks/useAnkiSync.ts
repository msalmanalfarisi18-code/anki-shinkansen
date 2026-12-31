import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { User } from 'firebase/auth';
import { auth, onAuthStateChanged, signOut } from '../lib/firebase';
import { ankiDb } from '../db/database';
import { migrateLegacyLocalStorage, type MigrationResult } from '../db/migrator';
import { ensureSeededDefaults, seedStarterIfEmpty, unburyExpiredCards } from '../db/repository';
import { classifySyncError, getLastSyncedAt, runFullDeltaSync } from '../db/syncEngine';
import type { SyncStateSummary } from '../types/anki';

export function useAnkiSync() {
  const [user, setUser] = useState<User | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [isGuest, setIsGuest] = useState<boolean>(() => {
    try {
      return localStorage.getItem('anki_v2_guest_mode') === 'true';
    } catch {
      return true;
    }
  });
  const [isReady, setIsReady] = useState(false);
  const [migrationInfo, setMigrationInfo] = useState<MigrationResult | null>(null);
  const [syncState, setSyncState] = useState<SyncStateSummary>({
    status: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
    activeUid: null,
  });

  const isSyncInFlightRef = useRef(false);
  const quotaPausedRef = useRef(false);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pendingCount = useLiveQuery(() => ankiDb.syncQueue.count(), [], 0);

  // Update pending count inside syncState reactively
  useEffect(() => {
    setSyncState(prev =>
      prev.pendingCount === pendingCount ? prev : { ...prev, pendingCount }
    );
  }, [pendingCount]);

  // 1. Bootstrap local-first IndexedDB immediately (defaults → legacy migration → starter if empty)
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        await ensureSeededDefaults();
        const mig = await migrateLegacyLocalStorage();
        if (active && mig.migrated) {
          setMigrationInfo(mig);
        }
        await unburyExpiredCards();
        await seedStarterIfEmpty();
      } catch (err) {
        console.error('[IndexedDB Bootstrap Error]', err);
      } finally {
        if (active) setIsReady(true);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // 2. Listen to Firebase Auth state
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async currentUser => {
      setUser(currentUser);
      setIsAuthLoading(false);
      if (currentUser) {
        setIsGuest(false);
        try {
          localStorage.removeItem('anki_v2_guest_mode');
        } catch {}
        const lastTs = await getLastSyncedAt(currentUser.uid);
        setSyncState(prev => ({
          ...prev,
          activeUid: currentUser.uid,
          lastSyncedAt: lastTs,
        }));
      } else {
        setSyncState(prev => ({
          ...prev,
          activeUid: null,
          status: navigator.onLine ? 'idle' : 'offline',
        }));
      }
    });
    return unsub;
  }, []);

  const executeSync = useCallback(
    async (uid: string, options?: { reconnect?: boolean; force?: boolean }) => {
      if (isSyncInFlightRef.current) return;
      if (quotaPausedRef.current && !options?.force && !options?.reconnect) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setSyncState(prev => ({ ...prev, status: 'offline', activeUid: uid }));
        return;
      }

      isSyncInFlightRef.current = true;
      setSyncState(prev => ({ ...prev, status: 'syncing', lastError: null, activeUid: uid }));

      try {
        const result = await runFullDeltaSync(uid, { reconnect: options?.reconnect });
        quotaPausedRef.current = false;
        setSyncState(prev => ({
          ...prev,
          status: 'synced',
          lastSyncedAt: result.syncedAt,
          lastError: null,
          activeUid: uid,
        }));
      } catch (err) {
        const classified = classifySyncError(err);
        if (classified.status === 'quota_limited') {
          quotaPausedRef.current = true;
        }
        setSyncState(prev => ({
          ...prev,
          status: classified.status,
          lastError: classified.message,
          activeUid: uid,
        }));
      } finally {
        isSyncInFlightRef.current = false;
      }
    },
    []
  );

  // 3. Initial sync on login once local DB is ready
  useEffect(() => {
    if (!isReady || !user) return;
    executeSync(user.uid);
  }, [isReady, user, executeSync]);

  // 4. Debounced auto-sync (2.5s) whenever local syncQueue grows while logged in
  useEffect(() => {
    if (!isReady || !user || pendingCount === 0 || quotaPausedRef.current) return;
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      executeSync(user.uid);
    }, 2500);
    return () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    };
  }, [isReady, user, pendingCount, executeSync]);

  // 5. Reconnect automatically when browser regains network or tab becomes visible
  useEffect(() => {
    const handleOnline = () => {
      if (user) {
        executeSync(user.uid);
      } else {
        setSyncState(prev => ({ ...prev, status: 'idle' }));
      }
    };
    const handleOffline = () => {
      setSyncState(prev => ({ ...prev, status: 'offline' }));
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && user && !quotaPausedRef.current) {
        executeSync(user.uid);
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [user, executeSync]);

  const enterGuestMode = useCallback(() => {
    setIsGuest(true);
    try {
      localStorage.setItem('anki_v2_guest_mode', 'true');
    } catch {}
  }, []);

  const syncNow = useCallback(() => {
    if (user) {
      return executeSync(user.uid, { force: true });
    }
  }, [user, executeSync]);

  const retryConnection = useCallback(() => {
    if (user) {
      quotaPausedRef.current = false;
      return executeSync(user.uid, { reconnect: true, force: true });
    }
  }, [user, executeSync]);

  const performLogout = useCallback(async () => {
    await signOut(auth);
    enterGuestMode();
    quotaPausedRef.current = false;
  }, [enterGuestMode]);

  return {
    user,
    isGuest,
    setIsGuest: (val: boolean) => {
      setIsGuest(val);
      try {
        if (val) localStorage.setItem('anki_v2_guest_mode', 'true');
        else localStorage.removeItem('anki_v2_guest_mode');
      } catch {}
    },
    isAuthLoading,
    isReady,
    migrationInfo,
    syncState,
    syncNow,
    retryConnection,
    performLogout,
    enterGuestMode,
  };
}
