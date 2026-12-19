/**
 * Pure multi-event lifecycle, registration availability, discovery ranking,
 * and platform-wide analytics helpers (browser + Node compatible).
 */
import { toJsDate } from './utils.js';

/**
 * Generates a Firestore-safe lowercase slug event ID from an event name.
 */
export function slugifyEventId(name, fallback = 'gdgc-event') {
  const base = String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
  const clean = base.length >= 3 ? base : fallback;
  return clean.replace(/^-+|-+$/g, '') || 'gdgc-event';
}

export function isValidEventId(eventId) {
  return typeof eventId === 'string' && /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(eventId);
}

/**
 * Derives authoritative event lifecycle and independent registration availability.
 * Preserves capacity === 0 (or null) as unlimited capacity.
 */
export function deriveEventState(eventDoc, nowMs = Date.now()) {
  if (!eventDoc) {
    return {
      lifecycle: 'draft',
      registrationState: 'draft',
      canRegister: false,
      spotsRemaining: null,
      registeredCount: 0,
      capacity: null,
      isFull: false
    };
  }

  const docStatus = eventDoc.status || 'draft';
  const startAt = toJsDate(eventDoc.startAt);
  const endAt = toJsDate(eventDoc.endAt);
  const regStart = toJsDate(eventDoc.registrationStart);
  const regEnd = toJsDate(eventDoc.registrationEnd);

  // capacity = 0 or null means unlimited
  const capacity = typeof eventDoc.capacity === 'number' && eventDoc.capacity > 0
    ? Math.floor(eventDoc.capacity)
    : null;
  const registeredCount = typeof eventDoc.registeredCount === 'number' && eventDoc.registeredCount >= 0
    ? Math.floor(eventDoc.registeredCount)
    : 0;

  const isFull = capacity !== null && registeredCount >= capacity;
  const spotsRemaining = capacity !== null ? Math.max(0, capacity - registeredCount) : null;

  let lifecycle = 'draft';
  if (docStatus === 'archived') {
    lifecycle = 'archived';
  } else if (docStatus === 'published') {
    if (endAt && nowMs > endAt.getTime()) {
      lifecycle = 'completed';
    } else if (startAt && nowMs >= startAt.getTime()) {
      lifecycle = 'ongoing';
    } else {
      lifecycle = 'upcoming';
    }
  }

  let registrationState = 'draft';
  if (lifecycle === 'archived') {
    registrationState = 'archived';
  } else if (lifecycle === 'draft') {
    registrationState = 'draft';
  } else if (lifecycle === 'completed') {
    registrationState = 'completed';
  } else if (eventDoc.registrationOpen === false) {
    registrationState = 'closed';
  } else if (regStart && nowMs < regStart.getTime()) {
    registrationState = 'opens_soon';
  } else if (regEnd && nowMs > regEnd.getTime()) {
    registrationState = 'closed';
  } else if (isFull) {
    registrationState = 'full';
  } else {
    registrationState = 'open';
  }

  return {
    lifecycle,
    registrationState,
    canRegister: registrationState === 'open',
    spotsRemaining,
    registeredCount,
    capacity,
    isFull
  };
}

/**
 * Returns the registration-timeline-aware countdown target and label for hero & detail views.
 */
export function getRegistrationCountdownTarget(eventDoc, nowMs = Date.now()) {
  const derived = deriveEventState(eventDoc, nowMs);
  if (!eventDoc || derived.lifecycle === 'draft' || derived.lifecycle === 'archived') {
    return { target: null, label: 'Unpublished', active: false };
  }
  if (derived.lifecycle === 'completed') {
    return { target: null, label: 'Event completed', active: false };
  }

  const regStart = toJsDate(eventDoc.registrationStart);
  const regEnd = toJsDate(eventDoc.registrationEnd);
  const startAt = toJsDate(eventDoc.startAt);
  const endAt = toJsDate(eventDoc.endAt);

  if (derived.registrationState === 'opens_soon' && regStart) {
    return { target: regStart, label: 'Registration opens in', active: true };
  }
  if (derived.registrationState === 'closed') {
    return { target: null, label: 'Registration closed', active: false };
  }
  if (derived.registrationState === 'full') {
    return { target: null, label: 'Fully booked', active: false };
  }
  // Open registration: count down to registrationEnd when provided; otherwise fallback to event window
  if (regEnd && regEnd.getTime() > nowMs) {
    return { target: regEnd, label: 'Registration closes in', active: true };
  }
  if (derived.lifecycle === 'upcoming' && startAt && startAt.getTime() > nowMs) {
    return { target: startAt, label: 'Event starts in', active: true };
  }
  if (derived.lifecycle === 'ongoing' && endAt && endAt.getTime() > nowMs) {
    return { target: endAt, label: 'Registration closes in', active: true };
  }
  return { target: null, label: 'Registration open', active: false };
}

/**
 * Organizes published events into hero (Ongoing first, then Upcoming) and discovery lists.
 * Completed events never enter the primary hero.
 */
export function rankEventsForDiscovery(events, nowMs = Date.now()) {
  const enriched = (events || [])
    .filter((ev) => ev && ev.status === 'published')
    .map((ev) => ({
      ...ev,
      _derived: deriveEventState(ev, nowMs),
      _startMs: toJsDate(ev.startAt)?.getTime() || Number.MAX_SAFE_INTEGER
    }));

  const ongoing = enriched
    .filter((e) => e._derived.lifecycle === 'ongoing')
    .sort((a, b) => Number(b._derived.canRegister) - Number(a._derived.canRegister) || a._startMs - b._startMs);

  const upcoming = enriched
    .filter((e) => e._derived.lifecycle === 'upcoming')
    .sort((a, b) => Number(b._derived.canRegister) - Number(a._derived.canRegister) || a._startMs - b._startMs);

  const completed = enriched
    .filter((e) => e._derived.lifecycle === 'completed')
    .sort((a, b) => b._startMs - a._startMs);

  // Hero strictly prioritizes Ongoing events first, then Upcoming events
  const hero = [...ongoing, ...upcoming];

  return {
    allPublished: [...ongoing, ...upcoming, ...completed],
    hero,
    ongoing,
    upcoming,
    completed
  };
}

/**
 * Aggregates GDGC-wide KPIs across events without mixing event-specific operational lists.
 */
export function aggregatePlatformStats(events, registrationsByEvent = {}, nowMs = Date.now()) {
  let publishedCount = 0;
  let draftCount = 0;
  let upcomingCount = 0;
  let ongoingCount = 0;
  let completedCount = 0;
  let totalRegistrations = 0;
  let totalCheckIns = 0;

  const perEvent = [];

  for (const ev of events || []) {
    const derived = deriveEventState(ev, nowMs);
    if (ev.status === 'published') publishedCount += 1;
    else if (ev.status === 'draft') draftCount += 1;

    if (derived.lifecycle === 'upcoming') upcomingCount += 1;
    else if (derived.lifecycle === 'ongoing') ongoingCount += 1;
    else if (derived.lifecycle === 'completed') completedCount += 1;

    const eventRegs = Array.isArray(registrationsByEvent[ev.id])
      ? registrationsByEvent[ev.id]
      : null;

    const regCount = eventRegs ? eventRegs.length : derived.registeredCount;
    const inCount = eventRegs
      ? eventRegs.filter((r) => r.status === 'checked_in').length
      : 0;

    totalRegistrations += regCount;
    totalCheckIns += inCount;

    perEvent.push({
      eventId: ev.id,
      name: ev.name,
      lifecycle: derived.lifecycle,
      registrationState: derived.registrationState,
      registrations: regCount,
      checkedIn: inCount,
      capacity: derived.capacity
    });
  }

  const checkInRate = totalRegistrations > 0
    ? Math.round((totalCheckIns / totalRegistrations) * 100)
    : 0;

  return {
    totalEvents: (events || []).length,
    publishedCount,
    draftCount,
    upcomingCount,
    ongoingCount,
    completedCount,
    totalRegistrations,
    totalCheckIns,
    checkInRate,
    perEvent
  };
}

/**
 * Faceted student catalogue filter:
 * - AND across dimensions (years, branches, status, search)
 * - OR within a dimension (years array, branches array)
 */
export function filterStudentsCatalogue(registrations, filters = {}) {
  const years = Array.isArray(filters.years) ? filters.years.filter(Boolean) : [];
  const branches = Array.isArray(filters.branches) ? filters.branches.filter(Boolean) : [];
  const status = filters.status || 'all';
  const q = String(filters.search || '').trim().toLowerCase();

  return (registrations || [])
    .filter((r) => {
      if (!r) return false;
      if (years.length > 0 && !years.includes(r.year)) return false;
      if (branches.length > 0 && !branches.includes(r.branch)) return false;
      if (status !== 'all' && r.status !== status) return false;
      if (q) {
        const matchRoll = (r.rollNumber || '').toLowerCase().includes(q);
        const matchName = (r.name || '').toLowerCase().includes(q);
        const matchEmail = (r.email || '').toLowerCase().includes(q);
        if (!matchRoll && !matchName && !matchEmail) return false;
      }
      return true;
    })
    .sort((a, b) => (a.rollNumber || '').localeCompare(b.rollNumber || ''));
}

export function paginateItems(items, page = 1, pageSize = 25) {
  const list = Array.isArray(items) ? items : [];
  const totalCount = list.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.max(1, Math.min(page, totalPages));
  const start = (safePage - 1) * pageSize;
  return {
    items: list.slice(start, start + pageSize),
    page: safePage,
    pageSize,
    totalCount,
    totalPages,
    hasPrev: safePage > 1,
    hasNext: safePage < totalPages
  };
}

/**
 * Filters check-ins from the preceding 3 hours, newest first, max 10 records.
 */
export function filterRecentCheckInsWindow(registrations, nowMs = Date.now(), windowMs = 3 * 60 * 60 * 1000, maxItems = 10) {
  const cutoffMs = nowMs - windowMs;
  return (registrations || [])
    .filter((r) => {
      if (!r || r.status !== 'checked_in' || !r.checkedInAt) return false;
      const ms = toJsDate(r.checkedInAt)?.getTime() || 0;
      return ms >= cutoffMs && ms <= nowMs + 60000;
    })
    .sort((a, b) => (toJsDate(b.checkedInAt)?.getTime() || 0) - (toJsDate(a.checkedInAt)?.getTime() || 0))
    .slice(0, maxItems);
}
