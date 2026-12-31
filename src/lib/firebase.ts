import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  addDoc,
  query,
  orderBy,
  limit,
  getDocs,
  doc,
  deleteDoc,
  updateDoc,
  onSnapshot,
  serverTimestamp,
  getDoc,
  increment,
  setDoc,
  writeBatch,
  where,
  disableNetwork,
  enableNetwork,
  type Firestore,
} from 'firebase/firestore';
import {
  getAuth,
  signInAnonymously,
  onAuthStateChanged,
  updateProfile,
  signOut,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider,
} from 'firebase/auth';

const DATABASE_ID = 'ai-studio-ankishinkansen-bae76a6c-887c-460f-8a37-a1a8ad3264eb';

const firebaseConfig = {
  projectId: 'trans-helper-ldzmz',
  appId: '1:1084972056969:web:fd1f53f9750a024b392158',
  apiKey: 'AIzaSyBfXpykKxfJKhC8VC8Uyv_beq-LQrbN-xI',
  authDomain: 'trans-helper-ldzmz.firebaseapp.com',
  storageBucket: 'trans-helper-ldzmz.firebasestorage.app',
  messagingSenderId: '1084972056969',
  measurementId: '',
};

const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();

let db: Firestore;
try {
  db = initializeFirestore(
    app,
    {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    },
    DATABASE_ID
  );
} catch {
  // Safe fallback for Vite HMR when Firestore was already initialized
  db = getFirestore(app, DATABASE_ID);
}

const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function isQuotaError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (!e) return false;
  return (
    e.code === 'resource-exhausted' ||
    (typeof e.message === 'string' &&
      (e.message.includes('resource-exhausted') || e.message.includes('Quota limit exceeded')))
  );
}

export function isNetworkOrOfflineError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (!e) return false;
  return (
    e.code === 'unavailable' ||
    e.code === 'timeout' ||
    (typeof e.message === 'string' &&
      (e.message.toLowerCase().includes('offline') ||
        e.message.toLowerCase().includes('network') ||
        e.message.toLowerCase().includes('failed to fetch')))
  );
}

export function isPermissionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (!e) return false;
  return (
    e.code === 'permission-denied' ||
    (typeof e.message === 'string' && e.message.toLowerCase().includes('permission'))
  );
}

export {
  app,
  db,
  auth,
  googleProvider,
  collection,
  addDoc,
  query,
  orderBy,
  limit,
  getDocs,
  doc,
  deleteDoc,
  updateDoc,
  onSnapshot,
  serverTimestamp,
  getDoc,
  increment,
  setDoc,
  writeBatch,
  where,
  disableNetwork,
  enableNetwork,
  signInAnonymously,
  onAuthStateChanged,
  updateProfile,
  signOut,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider,
};
