import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  doc,
  collection,
  collectionGroup,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  Timestamp,
  getCountFromServer
} from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js';

import { APP_CONFIG } from './config.js';
import { normalizeEmail, normalizeRollNumber, toJsDate } from './utils.js';
import { deriveEventState, slugifyEventId } from './events.js';

let app = null;
let auth = null;
let db = null;
let provider = null;

export function isFirebaseConfigured() {
  const cfg = APP_CONFIG.firebase;
  return Boolean(
    cfg &&
    cfg.apiKey &&
    !cfg.apiKey.startsWith('YOUR_') &&
    cfg.projectId &&
    !cfg.projectId.startsWith('YOUR_')
  );
}

export function initFirebase() {
  if (app) return { app, auth, db };
  app = initializeApp(APP_CONFIG.firebase);
  auth = getAuth(app);
  provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  try {
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager()
      })
    });
  } catch {
    db = getFirestore(app);
  }
  return { app, auth, db };
}

export function observeAuth(callback) {
  initFirebase();
  getRedirectResult(auth).catch(() => {});
  return onAuthStateChanged(auth, callback);
}

export async function signInWithGoogle() {
  initFirebase();
  try {
    return await signInWithPopup(auth, provider);
  } catch (err) {
    if (err?.code === 'auth/popup-blocked') {
      err.isPopupBlocked = true;
    }
    throw err;
  }
}

export async function signInWithGoogleRedirect() {
  initFirebase();
  return signInWithRedirect(auth, provider);
}

export async function signOutUser() {
  initFirebase();
  return signOut(auth);
}

export async function checkIsOrganizer(email) {
  initFirebase();
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  try {
    const snap = await getDoc(doc(db, 'organizers', normalized));
    return snap.exists();
  } catch (err) {
    if (err?.code === 'unavailable') throw err;
    return false;
  }
}

// ============================================================================
// Multi-Event Catalog & Management
// ============================================================================

function toFirestoreTimestampOrNull(value) {
  if (!value) return null;
  if (value instanceof Timestamp) return value;
  const d = toJsDate(value);
  return d ? Timestamp.fromDate(d) : null;
}

function normalizeCapacityInput(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Math.floor(Number(raw));
  if (Number.isNaN(n) || n < 0) return null;
  return n; // 0 means unlimited capacity
}

/**
 * Public listener constrained explicitly to published events.
 */
export function subscribePublishedEvents(onData, onError) {
  initFirebase();
  const q = query(
    collection(db, 'events'),
    where('status', '==', 'published'),
    orderBy('startAt', 'asc')
  );
  return onSnapshot(
    q,
    (snap) => {
      const list = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() }));
      onData(list);
    },
    onError
  );
}

/**
 * Organizer-only listener for all events (draft, published, archived).
 */
export function subscribeAllEvents(onData, onError) {
  initFirebase();
  const q = query(collection(db, 'events'), orderBy('startAt', 'asc'));
  return onSnapshot(
    q,
    (snap) => {
      const list = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() }));
      onData(list);
    },
    onError
  );
}

export async function fetchEventById(eventId) {
  initFirebase();
  const snap = await getDoc(doc(db, 'events', eventId));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function createEvent(input) {
  initFirebase();
  const desiredId = slugifyEventId(input.id || input.name);
  let eventId = desiredId;

  const existing = await getDoc(doc(db, 'events', eventId));
  if (existing.exists()) {
    const suffix = Math.random().toString(36).slice(2, 6);
    eventId = `${desiredId.slice(0, 56)}-${suffix}`;
  }

  const startAt = toFirestoreTimestampOrNull(input.startAt);
  if (!startAt) throw new Error('Event start date/time is required.');

  const payload = {
    id: eventId,
    name: String(input.name || '').trim(),
    tagline: String(input.tagline || '').trim(),
    description: String(input.description || '').trim(),
    venue: String(input.venue || '').trim(),
    status: input.status === 'published' ? 'published' : 'draft',
    startAt,
    endAt: toFirestoreTimestampOrNull(input.endAt),
    registrationOpen: input.registrationOpen !== false,
    registrationStart: toFirestoreTimestampOrNull(input.registrationStart),
    registrationEnd: toFirestoreTimestampOrNull(input.registrationEnd),
    capacity: normalizeCapacityInput(input.capacity),
    registeredCount: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  await setDoc(doc(db, 'events', eventId), payload);
  return eventId;
}

export async function updateEvent(eventId, updates) {
  initFirebase();
  const ref = doc(db, 'events', eventId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('Event not found.');
  const cur = snap.data();

  const nextCapacity = updates.capacity !== undefined
    ? normalizeCapacityInput(updates.capacity)
    : cur.capacity;

  const payload = {
    id: cur.id,
    name: updates.name !== undefined ? String(updates.name).trim() : cur.name,
    tagline: updates.tagline !== undefined ? String(updates.tagline).trim() : cur.tagline,
    description: updates.description !== undefined ? String(updates.description).trim() : cur.description,
    venue: updates.venue !== undefined ? String(updates.venue).trim() : cur.venue,
    status: updates.status !== undefined ? updates.status : cur.status,
    startAt: updates.startAt !== undefined ? toFirestoreTimestampOrNull(updates.startAt) : cur.startAt,
    endAt: updates.endAt !== undefined ? toFirestoreTimestampOrNull(updates.endAt) : cur.endAt,
    registrationOpen: updates.registrationOpen !== undefined ? Boolean(updates.registrationOpen) : cur.registrationOpen,
    registrationStart: updates.registrationStart !== undefined
      ? toFirestoreTimestampOrNull(updates.registrationStart)
      : cur.registrationStart,
    registrationEnd: updates.registrationEnd !== undefined
      ? toFirestoreTimestampOrNull(updates.registrationEnd)
      : cur.registrationEnd,
    capacity: nextCapacity,
    registeredCount: cur.registeredCount,
    createdAt: cur.createdAt,
    updatedAt: serverTimestamp()
  };

  await setDoc(ref, payload);
}

/**
 * Deletes a draft event. Published/archived events are blocked by Firestore Security Rules.
 */
export async function deleteDraftEvent(eventId) {
  initFirebase();
  const ref = doc(db, 'events', eventId);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('Event not found.');
  if (snap.data().status !== 'draft') {
    throw new Error('Only draft events can be deleted. Archive published events instead.');
  }
  await deleteDoc(ref);
}

// ============================================================================
// Multi-Event Student Registrations & Atomic Capacity Transactions
// ============================================================================

/**
 * Collection-group listener for all registrations belonging to a signed-in student.
 */
export function subscribeMyRegistrations(uid, onData, onError) {
  initFirebase();
  const q = query(collectionGroup(db, 'registrations'), where('uid', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const list = [];
      snap.forEach((d) => {
        const parentEventId = d.ref.parent?.parent?.id || null;
        const data = d.data();
        list.push({
          ...data,
          eventId: data.eventId || parentEventId
        });
      });
      onData(list);
    },
    onError
  );
}

export async function fetchEventOwnRegistration(eventId, uid) {
  initFirebase();
  const snap = await getDoc(doc(db, 'events', eventId, 'registrations', uid));
  return snap.exists() ? snap.data() : null;
}

/**
 * Atomic booking transaction: verifies published status, open registration timeline,
 * capacity (0/null = unlimited), duplicate booking, and roll-number lock.
 */
export async function registerForEvent(eventId, user, formValues, passSeed) {
  initFirebase();
  const uid = user.uid;
  const email = normalizeEmail(user.email);
  const rollNumber = normalizeRollNumber(formValues.rollNumber);

  const eventRef = doc(db, 'events', eventId);
  const regRef = doc(db, 'events', eventId, 'registrations', uid);
  const rollRef = doc(db, 'events', eventId, 'rollNumbers', rollNumber);

  return runTransaction(db, async (tx) => {
    // Do not tx.get(rollRef): rollNumbers/{roll} denies reads when doc does not exist yet.
    const [eventSnap, regSnap] = await Promise.all([
      tx.get(eventRef),
      tx.get(regRef)
    ]);

    if (!eventSnap.exists()) {
      const err = new Error('Event not found.');
      err.code = 'event-not-found';
      throw err;
    }
    if (regSnap.exists()) {
      const err = new Error('You are already registered for this event.');
      err.code = 'already-registered';
      throw err;
    }

    const evData = eventSnap.data();
    const derived = deriveEventState(evData, Date.now());
    if (!derived.canRegister) {
      const err = new Error(`Registration is currently ${derived.registrationState}.`);
      err.code = `registration-${derived.registrationState}`;
      throw err;
    }

    tx.set(regRef, {
      uid,
      eventId,
      name: formValues.name.trim(),
      rollNumber,
      branch: formValues.branch,
      year: formValues.year,
      email,
      phone: formValues.phone || null,
      photoURL: user.photoURL ? String(user.photoURL).slice(0, 500) : null,
      passSeed,
      status: 'registered',
      registeredAt: serverTimestamp(),
      checkedInAt: null,
      checkedInBy: null
    });

    tx.set(rollRef, {
      uid,
      createdAt: serverTimestamp()
    });

    tx.update(eventRef, {
      registeredCount: (evData.registeredCount || 0) + 1
    });
  });
}

/**
 * Atomic student cancellation: only permitted when status === 'registered' (not checked in).
 * Deletes registration + roll lock and releases 1 capacity slot.
 */
export async function cancelEventRegistration(eventId, uid) {
  initFirebase();
  const eventRef = doc(db, 'events', eventId);
  const regRef = doc(db, 'events', eventId, 'registrations', uid);

  return runTransaction(db, async (tx) => {
    const [eventSnap, regSnap] = await Promise.all([
      tx.get(eventRef),
      tx.get(regRef)
    ]);

    if (!eventSnap.exists() || !regSnap.exists()) {
      const err = new Error('Registration not found.');
      err.code = 'not-found';
      throw err;
    }

    const regData = regSnap.data();
    if (regData.status !== 'registered') {
      const err = new Error('Checked-in passes cannot be cancelled.');
      err.code = 'already-checked-in';
      throw err;
    }

    const rollRef = doc(db, 'events', eventId, 'rollNumbers', regData.rollNumber);
    const evData = eventSnap.data();

    tx.delete(regRef);
    tx.delete(rollRef);
    tx.update(eventRef, {
      registeredCount: Math.max(0, (evData.registeredCount || 1) - 1)
    });
  });
}

// ============================================================================
// Organizer Event-Scoped Monitoring, Recent Check-Ins & Student Catalogue
// ============================================================================

export function subscribeEventRegistrations(eventId, onData, onError) {
  initFirebase();
  return onSnapshot(
    collection(db, 'events', eventId, 'registrations'),
    (snap) => {
      const list = [];
      snap.forEach((d) => list.push(d.data()));
      onData(list);
    },
    onError
  );
}

/**
 * Live listener for check-ins from the preceding 3 hours, max 10 records, newest first.
 * Queries Firestore directly using status + checkedInAt cutoff + descending order.
 */
export function subscribeRecentCheckIns(eventId, onData, onError) {
  initFirebase();
  const threeHoursMs = 3 * 60 * 60 * 1000;
  const cutoff = Timestamp.fromMillis(Date.now() - threeHoursMs);
  const q = query(
    collection(db, 'events', eventId, 'registrations'),
    where('status', '==', 'checked_in'),
    where('checkedInAt', '>=', cutoff),
    orderBy('checkedInAt', 'desc'),
    limit(10)
  );
  return onSnapshot(
    q,
    (snap) => {
      const minMs = Date.now() - threeHoursMs;
      const list = [];
      snap.forEach((d) => {
        const data = d.data();
        const ts = toJsDate(data.checkedInAt)?.getTime() || 0;
        if (ts >= minMs) list.push(data);
      });
      onData(list.slice(0, 10));
    },
    onError
  );
}

/**
 * Determines whether the active catalogue filters can run as a direct server-side
 * Firestore paginated query with composite indexes.
 */
function buildServerCatalogueConstraints(filters) {
  const years = Array.isArray(filters.years) ? filters.years : [];
  const branches = Array.isArray(filters.branches) ? filters.branches : [];
  const status = filters.status || 'all';
  const search = String(filters.search || '').trim();

  if (search) return { canPaginateServerSide: false, constraints: [] };

  const multiCount = (years.length > 1 ? 1 : 0) + (branches.length > 1 ? 1 : 0);
  if (multiCount > 1) return { canPaginateServerSide: false, constraints: [] };

  const constraints = [];
  if (years.length === 1) constraints.push(where('year', '==', years[0]));
  else if (years.length > 1) constraints.push(where('year', 'in', years));

  if (branches.length === 1) constraints.push(where('branch', '==', branches[0]));
  else if (branches.length > 1) constraints.push(where('branch', 'in', branches));

  if (status !== 'all') constraints.push(where('status', '==', status));

  return { canPaginateServerSide: true, constraints };
}

/**
 * Server-side filtered & paginated student catalogue query.
 */
export async function fetchEventCataloguePage(eventId, { filters = {}, pageSize = 25, cursor = null } = {}) {
  initFirebase();
  const colRef = collection(db, 'events', eventId, 'registrations');
  const { canPaginateServerSide, constraints } = buildServerCatalogueConstraints(filters);

  if (!canPaginateServerSide) {
    return { serverHandled: false, items: [], totalCount: 0, hasNext: false, nextCursor: null };
  }

  const baseQ = query(colRef, ...constraints, orderBy('rollNumber', 'asc'));
  const pageQ = cursor
    ? query(baseQ, startAfter(cursor), limit(pageSize + 1))
    : query(baseQ, limit(pageSize + 1));

  const [countSnap, docsSnap] = await Promise.all([
    getCountFromServer(baseQ),
    getDocs(pageQ)
  ]);

  const docs = docsSnap.docs;
  const hasNext = docs.length > pageSize;
  const sliced = docs.slice(0, pageSize);

  return {
    serverHandled: true,
    items: sliced.map((d) => d.data()),
    totalCount: countSnap.data().count,
    hasNext,
    nextCursor: sliced.length > 0 ? sliced[sliced.length - 1] : null
  };
}

/**
 * Fetches all server-matched records for filtered CSV export when server-side filtering is active.
 */
export async function fetchEventCatalogueAllForExport(eventId, filters = {}) {
  initFirebase();
  const colRef = collection(db, 'events', eventId, 'registrations');
  const { canPaginateServerSide, constraints } = buildServerCatalogueConstraints(filters);

  const q = canPaginateServerSide
    ? query(colRef, ...constraints, orderBy('rollNumber', 'asc'))
    : query(colRef, orderBy('rollNumber', 'asc'));

  const snap = await getDocs(q);
  return snap.docs.map((d) => d.data());
}

export async function fetchEventRegistrationByUid(eventId, uid) {
  initFirebase();
  const snap = await getDoc(doc(db, 'events', eventId, 'registrations', uid));
  return snap.exists() ? snap.data() : null;
}

export async function checkInEventAttendee(eventId, uid, organizerEmail) {
  initFirebase();
  const actor = normalizeEmail(organizerEmail);
  const regRef = doc(db, 'events', eventId, 'registrations', uid);
  const logRef = doc(collection(db, 'events', eventId, 'checkinLog'));

  return runTransaction(db, async (tx) => {
    const snap = await tx.get(regRef);
    if (!snap.exists()) {
      return { outcome: 'not_found', data: null };
    }
    const data = snap.data();
    if (data.status === 'checked_in') {
      return { outcome: 'already_checked_in', data };
    }

    tx.update(regRef, {
      status: 'checked_in',
      checkedInAt: serverTimestamp(),
      checkedInBy: actor
    });

    tx.set(logRef, {
      uid: data.uid,
      rollNumber: data.rollNumber,
      action: 'check_in',
      by: actor,
      at: serverTimestamp()
    });

    return { outcome: 'checked_in', data };
  });
}

export async function undoCheckInEventAttendee(eventId, uid, organizerEmail) {
  initFirebase();
  const actor = normalizeEmail(organizerEmail);
  const regRef = doc(db, 'events', eventId, 'registrations', uid);
  const logRef = doc(collection(db, 'events', eventId, 'checkinLog'));

  return runTransaction(db, async (tx) => {
    const snap = await tx.get(regRef);
    if (!snap.exists()) {
      return { outcome: 'not_found', data: null };
    }
    const data = snap.data();
    if (data.status === 'registered') {
      return { outcome: 'already_registered', data };
    }

    tx.update(regRef, {
      status: 'registered',
      checkedInAt: null,
      checkedInBy: null
    });

    tx.set(logRef, {
      uid: data.uid,
      rollNumber: data.rollNumber,
      action: 'undo',
      by: actor,
      at: serverTimestamp()
    });

    return { outcome: 'undone', data };
  });
}
