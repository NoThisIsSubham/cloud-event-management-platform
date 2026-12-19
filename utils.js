/**
 * Pure formatting, validation, CSV, ICS, audio, and haptic helpers.
 */

const SOUND_MUTE_KEY = 'campus_pass_sound_muted';

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function normalizeRollNumber(roll) {
  return String(roll || '').trim();
}

export function validateName(name) {
  const clean = String(name || '').trim();
  if (clean.length < 2) return { ok: false, message: 'Please enter at least 2 characters.' };
  if (clean.length > 80) return { ok: false, message: 'Name must be 80 characters or fewer.' };
  return { ok: true, value: clean };
}

export function validateRollNumber(roll) {
  const clean = normalizeRollNumber(roll);
  if (!clean) return { ok: false, message: 'Roll number is required.' };
  if (!/^[0-9]{3,12}$/.test(clean)) {
    return {
      ok: false,
      message: 'Enter a 3–12 digit roll number (numbers 0–9 only, leading zeros are kept).'
    };
  }
  return { ok: true, value: clean };
}

export function validatePhone(phone) {
  const clean = String(phone || '').trim();
  if (!clean) return { ok: true, value: null };
  if (!/^[0-9]{10}$/.test(clean)) {
    return { ok: false, message: 'Enter a 10-digit mobile number or leave blank.' };
  }
  return { ok: true, value: clean };
}

export function isEmailAllowed(email, allowedDomain) {
  if (!allowedDomain) return true;
  const normalized = normalizeEmail(email);
  const domain = String(allowedDomain).trim().toLowerCase().replace(/^@/, '');
  return normalized.endsWith(`@${domain}`);
}

export function toJsDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value.seconds === 'number') return new Date(value.seconds * 1000);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function formatEventDate(dateLike) {
  const d = toJsDate(dateLike);
  if (!d) return '';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  }).format(d);
}

export function formatEventDateRange(startLike, endLike) {
  const start = toJsDate(startLike);
  if (!start) return '';
  const end = toJsDate(endLike);
  const startStr = formatEventDate(start);
  if (!end) return startStr;
  const sameDay = start.toDateString() === end.toDateString();
  if (sameDay) {
    const endTime = new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit'
    }).format(end);
    return `${startStr} – ${endTime}`;
  }
  return `${startStr} – ${formatEventDate(end)}`;
}

export function toDatetimeLocalValue(dateLike) {
  const d = toJsDate(dateLike);
  if (!d) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatTimeHHMM(dateLike) {
  const d = toJsDate(dateLike);
  if (!d) return '--:--';
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit'
  }).format(d);
}

export function getCountdownParts(targetDateLike, nowMs = Date.now()) {
  const target = toJsDate(targetDateLike);
  if (!target) return { days: '00', hours: '00', mins: '00', secs: '00', passed: false };
  const diff = target.getTime() - nowMs;
  if (diff <= 0) return { days: '00', hours: '00', mins: '00', secs: '00', passed: true };

  const totalSecs = Math.floor(diff / 1000);
  const days = Math.floor(totalSecs / 86400);
  const hours = Math.floor((totalSecs % 86400) / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return { days: pad(days), hours: pad(hours), mins: pad(mins), secs: pad(secs), passed: false };
}

function escapeIcsText(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function toIcsUtc(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function buildIcsContent(eventConfig) {
  const start = toJsDate(eventConfig.date || eventConfig.dateIso) || new Date();
  const end = new Date(start.getTime() + 3 * 60 * 60 * 1000);
  const now = new Date();
  const uid = `campus-event-${start.getTime()}@campus-event-pass`;

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Campus Event Pass//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${toIcsUtc(now)}`,
    `DTSTART:${toIcsUtc(start)}`,
    `DTEND:${toIcsUtc(end)}`,
    `SUMMARY:${escapeIcsText(eventConfig.name || 'Campus Event')}`,
    `LOCATION:${escapeIcsText(eventConfig.venue || '')}`,
    `DESCRIPTION:${escapeIcsText(eventConfig.tagline || 'Digital Campus Event Pass')}`,
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  let str = String(val);
  // Prevent spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildRegistrationsCsv(registrations) {
  const headers = [
    'uid',
    'name',
    'rollNumber',
    'branch',
    'year',
    'email',
    'phone',
    'status',
    'registeredAt',
    'checkedInAt',
    'checkedInBy'
  ];

  const rows = registrations.map((r) => {
    const regAt = toJsDate(r.registeredAt);
    const inAt = toJsDate(r.checkedInAt);
    return [
      r.uid,
      r.name,
      r.rollNumber,
      r.branch,
      r.year,
      r.email,
      r.phone || '',
      r.status,
      regAt ? regAt.toISOString() : '',
      inAt ? inAt.toISOString() : '',
      r.checkedInBy || ''
    ].map(escapeCsvCell).join(',');
  });

  return [headers.join(','), ...rows].join('\r\n');
}

export function bucketArrivals(registrations, bucketMinutes = 10) {
  const times = registrations
    .filter((r) => r.status === 'checked_in' && r.checkedInAt)
    .map((r) => toJsDate(r.checkedInAt))
    .filter(Boolean)
    .sort((a, b) => a.getTime() - b.getTime());

  if (times.length === 0) return [];

  const stepMs = bucketMinutes * 60 * 1000;
  const firstBucket = Math.floor(times[0].getTime() / stepMs) * stepMs;
  const lastBucket = Math.floor(times[times.length - 1].getTime() / stepMs) * stepMs;
  const maxBuckets = 24;
  const startBucket = Math.max(firstBucket, lastBucket - (maxBuckets - 1) * stepMs);

  const map = new Map();
  for (let t = startBucket; t <= lastBucket; t += stepMs) {
    map.set(t, 0);
  }
  for (const d of times) {
    const b = Math.floor(d.getTime() / stepMs) * stepMs;
    if (b >= startBucket) {
      map.set(b, (map.get(b) || 0) + 1);
    }
  }

  return Array.from(map.entries()).map(([ms, count]) => ({
    label: formatTimeHHMM(new Date(ms)),
    count
  }));
}

export function isSoundMuted(defaultEnabled = true) {
  try {
    const stored = globalThis.localStorage?.getItem(SOUND_MUTE_KEY);
    if (stored === null || stored === undefined) return !defaultEnabled;
    return stored === 'true';
  } catch {
    return !defaultEnabled;
  }
}

export function setSoundMuted(muted) {
  try {
    globalThis.localStorage?.setItem(SOUND_MUTE_KEY, muted ? 'true' : 'false');
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

let audioCtx = null;

export function playFeedbackSound(kind, defaultEnabled = true) {
  if (isSoundMuted(defaultEnabled)) return;
  try {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }

    const now = audioCtx.currentTime;
    const playTone = (freq, startOffset, dur, type = 'sine', gainVal = 0.14) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + startOffset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + startOffset + dur);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + dur + 0.02);
    };

    if (kind === 'checkin' || kind === 'success') {
      playTone(587.33, 0, 0.12, 'triangle', 0.16);
      playTone(880, 0.09, 0.22, 'triangle', 0.16);
    } else if (kind === 'error') {
      playTone(220, 0, 0.16, 'sawtooth', 0.1);
      playTone(175, 0.12, 0.22, 'sawtooth', 0.1);
    } else if (kind === 'warn') {
      playTone(440, 0, 0.14, 'sine', 0.12);
      playTone(392, 0.13, 0.16, 'sine', 0.12);
    }
  } catch {
    // Ignore audio API failures
  }
}

export function vibratePattern(pattern) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {
    // Ignore vibration errors
  }
}
