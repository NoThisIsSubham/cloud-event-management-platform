import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  generatePassSeed,
  computeTotpToken,
  verifyTotpToken,
  formatEventQrPayload,
  parseEventQrPayload,
  isQrAuthorizedForEvent,
  getSecondsRemainingInWindow
} from '../crypto.js';

import {
  slugifyEventId,
  isValidEventId,
  deriveEventState,
  getRegistrationCountdownTarget,
  rankEventsForDiscovery,
  aggregatePlatformStats,
  filterStudentsCatalogue,
  paginateItems,
  filterRecentCheckInsWindow
} from '../events.js';

import {
  normalizeEmail,
  normalizeRollNumber,
  validateName,
  validateRollNumber,
  validatePhone,
  isEmailAllowed,
  buildIcsContent,
  buildRegistrationsCsv,
  bucketArrivals,
  getCountdownParts
} from '../utils.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

await test('generatePassSeed produces 64 lowercase hex chars', () => {
  const s1 = generatePassSeed();
  const s2 = generatePassSeed();
  assert.match(s1, /^[0-9a-f]{64}$/);
  assert.match(s2, /^[0-9a-f]{64}$/);
  assert.notEqual(s1, s2);
});

await test('TOTP token verifies in current, -1, and +1 windows and rejects >60s old tokens', async () => {
  const seed = generatePassSeed();
  const baseSec = 1790000100; // aligned cleanly to 30s boundary
  const token = await computeTotpToken(seed, baseSec, 30);
  assert.match(token, /^[0-9a-f]{8}$/);

  const cur = await verifyTotpToken(seed, token, baseSec + 10, 30);
  assert.equal(cur.valid, true);
  assert.equal(cur.offset, 0);

  // +30s -> previous window (-1)
  const prevWin = await verifyTotpToken(seed, token, baseSec + 35, 30);
  assert.equal(prevWin.valid, true);
  assert.equal(prevWin.offset, -1);

  // -25s -> next window (+1)
  const nextWin = await verifyTotpToken(seed, token, baseSec - 10, 30);
  assert.equal(nextWin.valid, true);
  assert.equal(nextWin.offset, 1);

  // +65s -> expired (>2 windows away)
  const expired = await verifyTotpToken(seed, token, baseSec + 65, 30);
  assert.equal(expired.valid, false);
});

// Legacy EVT1 helpers removed in greenfield reset; covered by EVT2 tests below

await test('getSecondsRemainingInWindow stays in (0, 30]', () => {
  const rem = getSecondsRemainingInWindow(1790000110000, 30);
  assert.ok(rem > 0 && rem <= 30);
});

await test('normalization and validation helpers enforce spec constraints', () => {
  assert.equal(normalizeEmail(' Student@College.EDU '), 'student@college.edu');
  assert.equal(normalizeRollNumber(' 00742 '), '00742');

  assert.equal(validateName('A').ok, false);
  assert.equal(validateName('Ananya').ok, true);

  assert.equal(validateRollNumber('12').ok, false);
  assert.equal(validateRollNumber('1234567890123').ok, false);
  assert.equal(validateRollNumber('24cse001').ok, false);
  assert.equal(validateRollNumber('24-001').ok, false);
  assert.equal(validateRollNumber(' 007 ').value, '007');
  assert.equal(validateRollNumber('001234567890').value, '001234567890');

  assert.equal(validatePhone('').ok, true);
  assert.equal(validatePhone('').value, null);
  assert.equal(validatePhone('9876543210').ok, true);
  assert.equal(validatePhone('12345').ok, false);

  assert.equal(isEmailAllowed('a@gmail.com', ''), true);
  assert.equal(isEmailAllowed('a@college.edu', 'college.edu'), true);
  assert.equal(isEmailAllowed('a@gmail.com', 'college.edu'), false);
});

await test('buildRegistrationsCsv includes all fields and neutralizes formula injection', () => {
  const csv = buildRegistrationsCsv([
    {
      uid: 'u1',
      name: '=cmd|calc',
      rollNumber: '24CSE001',
      branch: 'CSE',
      year: '2nd',
      email: 'u1@test.com',
      phone: '9876543210',
      status: 'checked_in',
      registeredAt: new Date('2027-01-15T10:00:00Z'),
      checkedInAt: new Date('2027-01-15T11:30:00Z'),
      checkedInBy: 'org@test.com'
    }
  ]);
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes('checkedInBy'));
  assert.ok(lines[1].includes("'=cmd|calc"));
});

await test('buildIcsContent produces valid VCALENDAR structure', () => {
  const ics = buildIcsContent({
    name: 'Campus Fest 2027',
    tagline: 'Your pass',
    dateIso: '2027-01-15T17:00:00+05:30',
    venue: 'Main Auditorium'
  });
  assert.ok(ics.includes('BEGIN:VCALENDAR'));
  assert.ok(ics.includes('SUMMARY:Campus Fest 2027'));
  assert.ok(ics.includes('LOCATION:Main Auditorium'));
  assert.ok(ics.includes('END:VCALENDAR'));
});

await test('bucketArrivals and getCountdownParts compute expected outputs', () => {
  const buckets = bucketArrivals([
    { status: 'checked_in', checkedInAt: new Date('2027-01-15T17:02:00Z') },
    { status: 'checked_in', checkedInAt: new Date('2027-01-15T17:08:00Z') },
    { status: 'checked_in', checkedInAt: new Date('2027-01-15T17:21:00Z') },
    { status: 'registered', checkedInAt: null }
  ], 10);
  assert.equal(buckets.length, 3);
  assert.equal(buckets[0].count, 2);
  assert.equal(buckets[1].count, 0);
  assert.equal(buckets[2].count, 1);

  const cd = getCountdownParts('2027-01-15T17:00:00Z', Date.parse('2027-01-14T17:00:00Z'));
  assert.equal(cd.days, '01');
  assert.equal(cd.hours, '00');
});

await test('project JSON configs are valid JSON', () => {
  for (const rel of ['firebase.json', '.firebaserc', 'firestore.indexes.json', 'manifest.json']) {
    const raw = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    JSON.parse(raw);
  }
});

await test('EVT2-only QR payload formatting, parsing, and cross-event isolation (EVT1 rejected)', () => {
  const evt2 = formatEventQrPayload('cloud-jam-2027', 'userUid123', 'ab12cd34');
  assert.equal(evt2, 'EVT2.cloud-jam-2027.userUid123.ab12cd34');

  const parsed2 = parseEventQrPayload(evt2);
  assert.deepEqual(parsed2, {
    version: 2,
    eventId: 'cloud-jam-2027',
    uid: 'userUid123',
    token: 'ab12cd34'
  });

  assert.equal(isQrAuthorizedForEvent(parsed2, 'cloud-jam-2027'), true);
  assert.equal(isQrAuthorizedForEvent(parsed2, 'other-event'), false);

  // Legacy EVT1 must be rejected
  assert.equal(parseEventQrPayload('EVT1.userUid123.ab12cd34'), null);
  assert.equal(parseEventQrPayload('EVT2.bad event.uid.ab12cd34'), null);
  assert.equal(parseEventQrPayload('EVT2.ev.uid.nothex'), null);
});

await test('Separate registration and event timelines, capacity=0 unlimited, and countdown targets', () => {
  assert.equal(slugifyEventId('Campus Fest 2027!'), 'campus-fest-2027');
  assert.equal(isValidEventId('campus-fest-2027'), true);
  assert.equal(isValidEventId('a'), false);

  const day = 24 * 3600 * 1000;
  // Dec 10 regStart, Dec 20 regEnd, Dec 25 startAt, Dec 27 endAt
  const ev = {
    id: 'winter-jam',
    status: 'published',
    registrationOpen: true,
    registrationStart: new Date('2026-12-10T00:00:00Z'),
    registrationEnd: new Date('2026-12-20T00:00:00Z'),
    startAt: new Date('2026-12-25T00:00:00Z'),
    endAt: new Date('2026-12-27T00:00:00Z'),
    capacity: 0, // 0 means unlimited
    registeredCount: 150
  };

  // Before Dec 10 -> upcoming + opens_soon, countdown -> registrationStart
  const beforeReg = Date.parse('2026-12-05T12:00:00Z');
  const s1 = deriveEventState(ev, beforeReg);
  assert.equal(s1.lifecycle, 'upcoming');
  assert.equal(s1.registrationState, 'opens_soon');
  assert.equal(s1.canRegister, false);
  assert.equal(s1.capacity, null);
  assert.equal(s1.isFull, false);
  const c1 = getRegistrationCountdownTarget(ev, beforeReg);
  assert.equal(c1.label, 'Registration opens in');
  assert.equal(c1.target.getTime(), ev.registrationStart.getTime());

  // Dec 15 -> upcoming + open, countdown -> registrationEnd (not startAt)
  const duringReg = Date.parse('2026-12-15T12:00:00Z');
  const s2 = deriveEventState(ev, duringReg);
  assert.equal(s2.lifecycle, 'upcoming');
  assert.equal(s2.registrationState, 'open');
  assert.equal(s2.canRegister, true);
  const c2 = getRegistrationCountdownTarget(ev, duringReg);
  assert.equal(c2.label, 'Registration closes in');
  assert.equal(c2.target.getTime(), ev.registrationEnd.getTime());

  // Dec 22 -> upcoming + closed (event not completed!)
  const afterRegBeforeEvent = Date.parse('2026-12-22T12:00:00Z');
  const s3 = deriveEventState(ev, afterRegBeforeEvent);
  assert.equal(s3.lifecycle, 'upcoming');
  assert.equal(s3.registrationState, 'closed');
  assert.equal(s3.canRegister, false);
  assert.equal(getRegistrationCountdownTarget(ev, afterRegBeforeEvent).active, false);

  // Dec 26 -> ongoing + closed
  const duringEventClosed = Date.parse('2026-12-26T12:00:00Z');
  const s4 = deriveEventState(ev, duringEventClosed);
  assert.equal(s4.lifecycle, 'ongoing');
  assert.equal(s4.registrationState, 'closed');

  // Organizer restarts registration on Dec 26 until Dec 27
  const restarted = { ...ev, registrationEnd: new Date(duringEventClosed + day) };
  const s5 = deriveEventState(restarted, duringEventClosed);
  assert.equal(s5.lifecycle, 'ongoing');
  assert.equal(s5.registrationState, 'open');
  assert.equal(s5.canRegister, true);

  // Dec 28 -> completed
  const afterEvent = Date.parse('2026-12-28T12:00:00Z');
  const s6 = deriveEventState(ev, afterEvent);
  assert.equal(s6.lifecycle, 'completed');
  assert.equal(s6.registrationState, 'completed');
});

await test('rankEventsForDiscovery prioritizes ongoing then upcoming and excludes completed from hero', () => {
  const now = Date.parse('2027-01-15T12:00:00Z');
  const hour = 3600 * 1000;
  const ranked = rankEventsForDiscovery([
    { id: 'draft-ev', name: 'Draft', status: 'draft', startAt: new Date(now + hour), registeredCount: 0 },
    { id: 'past-hit', name: 'Past Hit', status: 'published', startAt: new Date(now - 10 * hour), endAt: new Date(now - hour), registrationOpen: true, registeredCount: 900 },
    { id: 'next-upcoming', name: 'Next Upcoming', status: 'published', startAt: new Date(now + 5 * hour), registrationOpen: true, registeredCount: 15 },
    { id: 'live-now', name: 'Live Now', status: 'published', startAt: new Date(now - hour), endAt: new Date(now + 3 * hour), registrationOpen: false, registeredCount: 5 }
  ], now);

  assert.equal(ranked.allPublished.length, 3);
  assert.equal(ranked.hero.length, 2);
  assert.equal(ranked.hero[0].id, 'live-now');
  assert.equal(ranked.hero[1].id, 'next-upcoming');
  assert.equal(ranked.completed[0].id, 'past-hit');
});

await test('filterRecentCheckInsWindow keeps only last 3 hours, newest first, max 10', () => {
  const now = Date.parse('2027-01-15T15:00:00Z');
  const mins = 60 * 1000;
  const list = [];
  for (let i = 1; i <= 12; i++) {
    list.push({ uid: `u${i}`, status: 'checked_in', checkedInAt: new Date(now - i * 10 * mins) });
  }
  list.push({ uid: 'too-old', status: 'checked_in', checkedInAt: new Date(now - 190 * mins) });
  list.push({ uid: 'not-in', status: 'registered', checkedInAt: null });

  const res = filterRecentCheckInsWindow(list, now);
  assert.equal(res.length, 10);
  assert.equal(res[0].uid, 'u1');
  assert.equal(res[9].uid, 'u10');
});

await test('filterStudentsCatalogue and paginateItems combine AND/OR facets and search cleanly', () => {
  const regs = [
    { uid: '1', name: 'Ananya Sharma', rollNumber: '001', email: 'ananya@college.edu', branch: 'CSE', year: '2nd', status: 'registered' },
    { uid: '2', name: 'Rohan Verma', rollNumber: '002', email: 'rohan@college.edu', branch: 'CSE', year: '2nd', status: 'checked_in' },
    { uid: '3', name: 'Meera Nair', rollNumber: '003', email: 'meera@college.edu', branch: 'IT', year: '3rd', status: 'registered' },
    { uid: '4', name: 'Kabir Das', rollNumber: '004', email: 'kabir@college.edu', branch: 'ECE', year: '2nd', status: 'registered' }
  ];

  // Year = 2nd AND Branch = CSE AND Status = Not Checked In
  const r1 = filterStudentsCatalogue(regs, { years: ['2nd'], branches: ['CSE'], status: 'registered' });
  assert.equal(r1.length, 1);
  assert.equal(r1[0].uid, '1');

  // Branch = CSE OR IT AND Year = 2nd OR 3rd
  const r2 = filterStudentsCatalogue(regs, { years: ['2nd', '3rd'], branches: ['CSE', 'IT'], status: 'all' });
  assert.equal(r2.length, 3);

  // Search + filter
  const r3 = filterStudentsCatalogue(regs, { years: ['2nd'], search: 'kabir' });
  assert.equal(r3.length, 1);
  assert.equal(r3[0].uid, '4');

  // Pagination
  const p1 = paginateItems(r2, 1, 2);
  assert.equal(p1.items.length, 2);
  assert.equal(p1.totalPages, 2);
  assert.equal(p1.hasNext, true);
  const p2 = paginateItems(r2, 2, 2);
  assert.equal(p2.items.length, 1);
  assert.equal(p2.hasNext, false);
});

await test('aggregatePlatformStats sums across events cleanly', () => {
  const now = Date.parse('2027-01-15T12:00:00Z');
  const hour = 3600 * 1000;
  const stats = aggregatePlatformStats([
    { id: 'e1', name: 'E1', status: 'published', startAt: new Date(now + hour), capacity: 100, registeredCount: 2 },
    { id: 'e2', name: 'E2', status: 'draft', startAt: new Date(now + 2 * hour), capacity: 50, registeredCount: 0 }
  ], {
    e1: [{ status: 'checked_in' }, { status: 'registered' }]
  }, now);

  assert.equal(stats.publishedCount, 1);
  assert.equal(stats.draftCount, 1);
  assert.equal(stats.totalRegistrations, 2);
  assert.equal(stats.totalCheckIns, 1);
  assert.equal(stats.checkInRate, 50);
});

console.log(`\nAll ${passed} unit tests passed.`);
