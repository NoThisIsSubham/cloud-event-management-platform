import { APP_CONFIG } from './config.js';
import {
  generatePassSeed,
  getTimeWindow,
  getSecondsRemainingInWindow,
  computeTotpToken,
  verifyTotpToken,
  formatEventQrPayload,
  parseEventQrPayload,
  isQrAuthorizedForEvent
} from './crypto.js';
import {
  normalizeRollNumber,
  validateName,
  validateRollNumber,
  validatePhone,
  isEmailAllowed,
  formatEventDate,
  formatEventDateRange,
  formatTimeHHMM,
  toDatetimeLocalValue,
  getCountdownParts,
  buildIcsContent,
  buildRegistrationsCsv,
  bucketArrivals,
  isSoundMuted,
  setSoundMuted,
  playFeedbackSound,
  vibratePattern,
  toJsDate
} from './utils.js';
import {
  deriveEventState,
  getRegistrationCountdownTarget,
  rankEventsForDiscovery,
  aggregatePlatformStats,
  filterStudentsCatalogue,
  paginateItems,
  filterRecentCheckInsWindow
} from './events.js';
import {
  isFirebaseConfigured,
  observeAuth,
  signInWithGoogle,
  signInWithGoogleRedirect,
  signOutUser,
  checkIsOrganizer,
  subscribePublishedEvents,
  subscribeAllEvents,
  fetchEventById,
  createEvent,
  updateEvent,
  deleteDraftEvent,
  subscribeMyRegistrations,
  fetchEventOwnRegistration,
  registerForEvent,
  cancelEventRegistration,
  subscribeEventRegistrations,
  subscribeRecentCheckIns,
  fetchEventCataloguePage,
  fetchEventCatalogueAllForExport,
  fetchEventRegistrationByUid,
  checkInEventAttendee,
  undoCheckInEventAttendee
} from './firebase-service.js';
import {
  initMotion,
  animateViewEnter,
  animateRegStep,
  animateTabEnter,
  pulseQrRotation
} from './fx/motion.js';

// ============================================================================
// Application State
// ============================================================================
const state = {
  user: null,
  isOrganizer: false,
  intendedRole: null, // 'student' | 'organizer' | null
  mode: 'student', // 'student' | 'organizer'
  studentView: 'discover', // 'discover' | 'explore' | 'event-detail' | 'register' | 'passes' | 'pass' | 'account' | 'closed'
  organizerTab: 'overview', // 'overview' | 'events' | 'scanner' | 'search' | 'dashboard'
  orgEventsSubtab: 'draft', // 'draft' | 'published'

  publishedEvents: [],
  allEvents: [],
  myRegistrations: [],
  previousPassStatuses: new Map(),
  myRegsResolved: false,

  heroIndex: 0,
  selectedEventId: null,
  activePassEventId: null,
  exploreSearch: '',
  exploreFilter: 'all',

  // Organizer multi-event state
  selectedOrganizerEventId: null, // eventId or '__all__' (dashboard only)
  eventRegistrations: [],
  recentCheckIns: [],
  registrationsByEvent: {},
  editingEventId: null,
  restartRegEventId: null,
  confirmActionKey: null,
  confirmActionTimer: null,

  // Student Catalogue (Faceted Search + Pagination)
  catalogue: {
    years: [],
    branches: [],
    status: 'all',
    search: '',
    page: 1,
    pageSize: 25,
    serverCursors: [null],
    items: [],
    totalCount: 0,
    hasNext: false,
    serverHandled: false,
    loading: false,
    searchTimer: null
  },

  // Listeners
  unsubPublishedEvents: null,
  unsubAllEvents: null,
  unsubMyRegs: null,
  unsubOrgEventRegs: null,
  unsubRecentCheckIns: null,
  subscribedOrgEventId: null,

  // Registration wizard
  regStep: 0,
  regSubmitting: false,
  regData: {
    name: '',
    rollNumber: '',
    branch: APP_CONFIG.branches[0] || 'CSE',
    year: APP_CONFIG.years[0] || '1st',
    phone: ''
  },

  // Timers & hardware handles
  countdownTimer: null,
  qrTicker: null,
  qrActiveKey: null,
  lastQrWindow: null,
  lastQrPayload: '',
  wakeLock: null,
  cameraStream: null,
  scannerRaf: null,
  lastScanFrameAt: 0,
  scannerBusy: false,
  scannerPaused: false,
  torchEnabled: false,
  barcodeDetector: null,
  undoConfirmUid: null,
  undoConfirmTimer: null
};

const $ = (id) => document.getElementById(id);

// ============================================================================
// Initialization & Global Events
// ============================================================================
function init() {
  registerServiceWorker();
  bindGlobalEvents();
  bindNavigationEvents();
  bindRegistrationEvents();
  bindPassEvents();
  bindOrganizerEvents();
  initMotion();
  updateSoundButtonUi();
  updateOnlineStatus();
  startHeroCountdown();

  if (!isFirebaseConfigured()) {
    renderDiscoverView();
    setView('discover');
    showAlert(
      'Firebase is not configured yet. Add your Firebase web config in config.js (see DEPLOY.md).',
      true
    );
    return;
  }

  // Public discovery listener (strictly constrained to status == 'published')
  state.unsubPublishedEvents = subscribePublishedEvents(
    (events) => {
      state.publishedEvents = events;
      renderStudentActiveView();
    },
    () => {
      renderDiscoverView();
    }
  );

  setView('loading');
  observeAuth(handleAuthStateChanged);
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }
}

function updateOnlineStatus() {
  const offline = !navigator.onLine;
  $('offline-badge').classList.toggle('hidden', !offline);
}

function showAlert(message, sticky = false) {
  const banner = $('alert-banner');
  $('alert-banner-text').textContent = message;
  banner.classList.remove('hidden');
  if (!sticky) {
    clearTimeout(banner._hideTimer);
    banner._hideTimer = setTimeout(() => banner.classList.add('hidden'), 7000);
  }
}

function hideAlert() {
  $('alert-banner').classList.add('hidden');
}

function announceSr(text) {
  const el = $('sr-live');
  el.textContent = '';
  requestAnimationFrame(() => {
    el.textContent = text;
  });
}

function setView(viewName) {
  const views = [
    'loading',
    'discover',
    'explore',
    'event-detail',
    'register',
    'passes',
    'pass',
    'account',
    'closed',
    'organizer'
  ];
  for (const name of views) {
    const el = $(`view-${name}`);
    if (!el) continue;
    const active = name === viewName;
    el.classList.toggle('hidden', !active);
    el.classList.toggle('active', active);
  }

  if (viewName !== 'pass') {
    stopQrTicker();
    closeBoostModal();
    releaseWakeLock();
  }
  if (viewName !== 'organizer') {
    stopScanner();
  }
  syncTopbarNav(viewName);
  animateViewEnter(viewName);
}

function syncTopbarNav(activeView) {
  const studentNav = $('student-nav');
  studentNav.classList.toggle('hidden', activeView === 'organizer');

  const navMap = {
    discover: 'discover',
    explore: 'explore',
    'event-detail': 'explore',
    register: 'explore',
    passes: 'passes',
    pass: 'passes',
    account: 'account'
  };
  const currentNav = navMap[activeView] || 'discover';
  document.querySelectorAll('.nav-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === currentNav);
  });
}

function bindGlobalEvents() {
  window.addEventListener('online', updateOnlineStatus);
  window.addEventListener('offline', updateOnlineStatus);
  $('alert-banner-close').addEventListener('click', hideAlert);

  const handleSignInClick = async (btn, intendedRole) => {
    hideAlert();
    state.intendedRole = intendedRole;
    btn.disabled = true;
    let redirectFallbackTimer = null;
    try {
      await signInWithGoogle();
    } catch (err) {
      if (err?.isPopupBlocked || err?.code === 'auth/popup-blocked') {
        showAlert('Sign-in popup was blocked by your browser. Redirecting to Google Sign-In…');
        redirectFallbackTimer = setTimeout(() => {
          btn.disabled = false;
          showAlert('Could not open Google Sign-In. Please allow popups for this site and try again.');
        }, 4000);
        try {
          await signInWithGoogleRedirect();
          return;
        } catch (redirErr) {
          clearTimeout(redirectFallbackTimer);
          state.intendedRole = null;
          showAlert(`Sign-in failed: ${friendlyAuthError(redirErr)}`);
        }
      } else {
        state.intendedRole = null;
        if (err?.code !== 'auth/popup-closed-by-user') {
          showAlert(friendlyAuthError(err));
        }
      }
    } finally {
      if (!redirectFallbackTimer) {
        btn.disabled = false;
      }
    }
  };

  $('btn-google-signin').addEventListener('click', () => handleSignInClick($('btn-google-signin'), 'student'));
  $('btn-google-organizer').addEventListener('click', () => handleSignInClick($('btn-google-organizer'), 'organizer'));
  $('btn-topbar-signin').addEventListener('click', () => handleSignInClick($('btn-topbar-signin'), 'student'));

  const handleSignOut = async () => {
    state.intendedRole = null;
    try {
      await signOutUser();
    } catch {
      showAlert('Could not sign out right now. Please try again.');
    }
  };
  $('btn-sign-out').addEventListener('click', handleSignOut);
  $('btn-account-signout').addEventListener('click', handleSignOut);

  $('btn-mute-toggle').addEventListener('click', () => {
    const muted = !isSoundMuted(APP_CONFIG.soundDefaultEnabled);
    setSoundMuted(muted);
    updateSoundButtonUi();
  });

  $('btn-role-toggle').addEventListener('click', () => {
    if (!state.isOrganizer) return;
    state.mode = state.mode === 'organizer' ? 'student' : 'organizer';
    routeCurrentUser();
  });
}

function bindNavigationEvents() {
  $('topbar-home-btn').addEventListener('click', () => {
    state.mode = 'student';
    openStudentView('discover');
  });

  document.querySelectorAll('.nav-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mode = 'student';
      openStudentView(btn.dataset.nav);
    });
  });

  $('btn-hero-explore').addEventListener('click', () => openStudentView('explore'));
  $('btn-closed-explore').addEventListener('click', () => openStudentView('explore'));
  $('btn-passes-explore').addEventListener('click', () => openStudentView('explore'));
  $('btn-account-passes').addEventListener('click', () => openStudentView('passes'));

  $('btn-hero-prev').addEventListener('click', () => {
    const list = getHeroEventsList();
    if (list.length <= 1) return;
    state.heroIndex = (state.heroIndex - 1 + list.length) % list.length;
    renderDiscoverView();
  });

  $('btn-hero-next').addEventListener('click', () => {
    const list = getHeroEventsList();
    if (list.length <= 1) return;
    state.heroIndex = (state.heroIndex + 1) % list.length;
    renderDiscoverView();
  });

  $('btn-hero-details').addEventListener('click', () => {
    const heroEv = getCurrentHeroEvent();
    if (heroEv?.id) openEventDetail(heroEv.id);
    else openStudentView('explore');
  });

  $('btn-hero-primary').addEventListener('click', () => {
    const heroEv = getCurrentHeroEvent();
    if (!heroEv) {
      openStudentView('explore');
      return;
    }
    const existingReg = getRegistrationForEvent(heroEv.id);
    if (existingReg) {
      openDigitalPass(heroEv.id);
      return;
    }
    openEventDetail(heroEv.id);
  });

  $('explore-search-input').addEventListener('input', (e) => {
    state.exploreSearch = e.target.value;
    renderExploreView();
  });

  document.querySelectorAll('#explore-filters .filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.exploreFilter = chip.dataset.filter;
      document.querySelectorAll('#explore-filters .filter-chip').forEach((c) => {
        c.classList.toggle('active', c === chip);
      });
      renderExploreView();
    });
  });

  $('btn-detail-back').addEventListener('click', () => openStudentView('explore'));
  $('btn-reg-cancel-flow').addEventListener('click', () => {
    if (state.selectedEventId) openEventDetail(state.selectedEventId);
    else openStudentView('explore');
  });
  $('btn-pass-back').addEventListener('click', () => openStudentView('passes'));

  $('btn-detail-primary').addEventListener('click', handleDetailPrimaryAction);
  $('btn-detail-calendar').addEventListener('click', () => {
    const ev = findEventById(state.selectedEventId);
    if (ev) downloadEventIcs(ev);
  });
  $('btn-detail-cancel').addEventListener('click', handleCancelRegistrationClick);
}

function updateSoundButtonUi() {
  const muted = isSoundMuted(APP_CONFIG.soundDefaultEnabled);
  const onIcon = $('icon-sound-on');
  const offIcon = $('icon-sound-off');
  if (onIcon && offIcon) {
    onIcon.classList.toggle('hidden', muted);
    offIcon.classList.toggle('hidden', !muted);
  }
  $('btn-mute-toggle').setAttribute('aria-label', muted ? 'Unmute sound effects' : 'Mute sound effects');
}

function friendlyAuthError(err) {
  const code = err?.code || '';
  if (code === 'auth/network-request-failed') return 'You appear to be offline. Connect to the internet to sign in.';
  if (code === 'auth/unauthorized-domain') return 'This domain is not authorized in Firebase Auth settings. See DEPLOY.md.';
  if (code === 'auth/cancelled-popup-request') return 'Sign-in was interrupted. Please try again.';
  return err?.message || 'Authentication failed. Please try again.';
}

// ============================================================================
// Auth Routing & Firestore Listeners
// ============================================================================
function cleanupUserListeners() {
  if (state.unsubMyRegs) {
    state.unsubMyRegs();
    state.unsubMyRegs = null;
  }
  if (state.unsubAllEvents) {
    state.unsubAllEvents();
    state.unsubAllEvents = null;
  }
  detachOrgEventListener();
  stopScanner();
  stopQrTicker();
  state.allEvents = [];
  state.myRegistrations = [];
  state.previousPassStatuses.clear();
  state.myRegsResolved = false;
  state.eventRegistrations = [];
  state.recentCheckIns = [];
  state.registrationsByEvent = {};
}

function detachOrgEventListener() {
  if (state.unsubOrgEventRegs) {
    state.unsubOrgEventRegs();
    state.unsubOrgEventRegs = null;
  }
  if (state.unsubRecentCheckIns) {
    state.unsubRecentCheckIns();
    state.unsubRecentCheckIns = null;
  }
  state.subscribedOrgEventId = null;
  state.recentCheckIns = [];
}

async function handleAuthStateChanged(user) {
  cleanupUserListeners();
  hideAlert();
  state.user = user || null;
  state.isOrganizer = false;
  state.mode = 'student';

  const signedIn = Boolean(user);
  $('btn-sign-out').classList.toggle('hidden', !signedIn);
  $('btn-mute-toggle').classList.toggle('hidden', !signedIn);
  $('btn-topbar-signin').classList.toggle('hidden', signedIn);
  $('nav-passes').classList.toggle('hidden', !signedIn);
  $('nav-account').classList.toggle('hidden', !signedIn);
  $('btn-role-toggle').classList.add('hidden');

  if (!user) {
    state.intendedRole = null;
    state.studentView = 'discover';
    routeCurrentUser();
    return;
  }

  if (!isEmailAllowed(user.email, APP_CONFIG.allowedEmailDomain)) {
    const domain = APP_CONFIG.allowedEmailDomain;
    state.intendedRole = null;
    await signOutUser().catch(() => {});
    showAlert(`Please sign in with your @${domain} Google account.`);
    routeCurrentUser();
    return;
  }

  setView('loading');

  try {
    state.isOrganizer = await checkIsOrganizer(user.email);
    const intended = state.intendedRole;
    state.intendedRole = null;

    if (intended === 'organizer') {
      if (state.isOrganizer) {
        state.mode = 'organizer';
      } else {
        state.mode = 'student';
        showAlert(
          `Organizer access denied: ${user.email} is not on the GDGC organizer allow-list. Signed in as Student.`,
          true
        );
      }
    } else if (intended === 'student') {
      state.mode = 'student';
    } else {
      state.mode = state.isOrganizer ? 'organizer' : 'student';
    }

    // Collection-group listener for all passes owned by this student uid
    state.unsubMyRegs = subscribeMyRegistrations(
      user.uid,
      (regs) => {
        for (const r of regs) {
          const prev = state.previousPassStatuses.get(r.eventId);
          if (
            state.myRegsResolved &&
            prev === 'registered' &&
            r.status === 'checked_in' &&
            state.studentView === 'pass' &&
            state.activePassEventId === r.eventId
          ) {
            triggerCheckInMoment(r, findEventById(r.eventId));
          }
          state.previousPassStatuses.set(r.eventId, r.status);
        }
        state.myRegsResolved = true;
        state.myRegistrations = regs;
        updatePassesNavBadge();
        renderStudentActiveView();
        if (state.studentView === 'pass' && state.activePassEventId) {
          const curReg = getRegistrationForEvent(state.activePassEventId);
          if (curReg) renderPassView(curReg);
        }
      },
      (err) => {
        if (!state.myRegsResolved) {
          showAlert(`Could not load your passes (${err?.code || 'network error'}).`);
        }
      }
    );

    if (state.isOrganizer) {
      state.unsubAllEvents = subscribeAllEvents(
        (events) => {
          state.allEvents = events;
          syncOrganizerEventSelector();
          renderOrganizerViews();
        },
        (err) => {
          showAlert(`Organizer events sync error: ${err?.message || 'permission denied'}`);
        }
      );
    }

    routeCurrentUser();
  } catch {
    showAlert('Unable to connect to event server. Showing cached data if available.');
    state.mode = 'student';
    routeCurrentUser();
  }
}

function updatePassesNavBadge() {
  const count = state.myRegistrations.length;
  const badge = $('nav-passes-count');
  badge.textContent = String(count);
  badge.classList.toggle('hidden', count === 0);
}

function routeCurrentUser() {
  const toggleBtn = $('btn-role-toggle');
  if (state.user && state.isOrganizer) {
    toggleBtn.classList.remove('hidden');
    toggleBtn.textContent = state.mode === 'organizer' ? 'Student View' : 'Organizer';
    if (state.mode === 'organizer') {
      setView('organizer');
      activateOrganizerTab(state.organizerTab);
      return;
    }
  } else {
    toggleBtn.classList.add('hidden');
  }

  openStudentView(state.studentView || 'discover');
}

function openStudentView(viewName) {
  if (!state.user && (viewName === 'passes' || viewName === 'account' || viewName === 'register' || viewName === 'pass')) {
    viewName = 'discover';
  }
  state.studentView = viewName;
  renderStudentActiveView();
  setView(viewName);
}

function renderStudentActiveView() {
  if (state.mode !== 'student') return;
  if (state.studentView === 'discover') renderDiscoverView();
  else if (state.studentView === 'explore') renderExploreView();
  else if (state.studentView === 'event-detail') renderEventDetailView();
  else if (state.studentView === 'passes') renderMyPassesView();
  else if (state.studentView === 'account') renderAccountView();
}

// ============================================================================
// Event Lookup & Helpers
// ============================================================================
function findEventById(eventId) {
  if (!eventId) return null;
  return state.allEvents.find((e) => e.id === eventId)
    || state.publishedEvents.find((e) => e.id === eventId)
    || null;
}

function getRegistrationForEvent(eventId) {
  return state.myRegistrations.find((r) => r.eventId === eventId) || null;
}

function getHeroEventsList() {
  return rankEventsForDiscovery(state.publishedEvents, Date.now()).hero;
}

function getCurrentHeroEvent() {
  const list = getHeroEventsList();
  if (list.length === 0) return null;
  if (state.heroIndex >= list.length) state.heroIndex = 0;
  return list[state.heroIndex];
}

function formatStatusLabel(derived) {
  if (derived.lifecycle === 'draft') return { text: 'Draft', cls: 'status-draft' };
  if (derived.lifecycle === 'archived') return { text: 'Archived', cls: 'status-draft' };
  if (derived.lifecycle === 'completed') return { text: 'Completed', cls: 'status-draft' };
  if (derived.lifecycle === 'ongoing') return { text: 'Ongoing', cls: 'status-ongoing' };
  if (derived.registrationState === 'full') return { text: 'Full', cls: 'status-full' };
  if (derived.registrationState === 'closed') return { text: 'Closed', cls: 'status-closed' };
  if (derived.registrationState === 'opens_soon') return { text: 'Opens soon', cls: 'status-soon' };
  return { text: 'Open', cls: 'status-registered' };
}

function formatRegBadgeText(derived) {
  const map = {
    open: 'Reg Open',
    opens_soon: 'Opens Soon',
    full: 'Full',
    closed: 'Reg Closed',
    completed: 'Ended',
    archived: 'Archived',
    draft: 'Draft'
  };
  return map[derived.registrationState] || 'Reg Closed';
}

function formatSpotsSummary(derived) {
  if (derived.capacity === null) {
    return `${derived.registeredCount} registered · Unlimited`;
  }
  const left = derived.spotsRemaining;
  return left === 0
    ? `${derived.registeredCount} / ${derived.capacity} · Full`
    : `${left} of ${derived.capacity} spots left`;
}

// ============================================================================
// Student Experience: Discover, Explore, Event Details, Passes, Account
// ============================================================================
function renderDiscoverView() {
  const ranked = rankEventsForDiscovery(state.publishedEvents, Date.now());
  const heroList = ranked.hero;
  const hasHero = heroList.length > 0;
  if (state.heroIndex >= heroList.length) state.heroIndex = 0;
  const heroEv = hasHero ? heroList[state.heroIndex] : null;

  const signInStack = $('dual-auth-stack');
  const primaryHeroBtn = $('btn-hero-primary');
  const detailsBtn = $('btn-hero-details');
  const domainHint = $('landing-domain-hint');

  if (!hasHero) {
    $('hero-status-row').classList.add('hidden');
    $('hero-countdown-caption').classList.add('hidden');
    $('landing-countdown').classList.add('hidden');
    $('hero-carousel-controls').classList.add('hidden');

    $('landing-title').textContent = 'GDGC Campus Events';
    $('landing-tagline').textContent = 'Google Developer Groups on Campus';
    $('landing-meta').textContent = ranked.completed.length > 0
      ? 'No ongoing or upcoming events right now. Browse completed events or check back soon.'
      : 'No events are live yet. Check back soon for upcoming GDGC sessions, workshops, and hackathons.';

    $('preview-event-name').textContent = 'GDGC Campus Pass';
    $('preview-event-venue').textContent = 'Rotating EVT2 Entry Pass';
    $('preview-holder-name').textContent = state.user?.displayName || 'Your Name';
    const prevRibbon = $('preview-status-ribbon');
    prevRibbon.textContent = 'Ready';
    prevRibbon.className = 'status-ribbon status-draft';

    detailsBtn.classList.add('hidden');
    if (!state.user) {
      signInStack.classList.remove('hidden');
      primaryHeroBtn.classList.add('hidden');
      domainHint.textContent = APP_CONFIG.allowedEmailDomain
        ? `Sign in with your @${APP_CONFIG.allowedEmailDomain} Google account.`
        : 'Sign in as a Student to view passes, or use Organizer Access to create events.';
    } else {
      signInStack.classList.add('hidden');
      primaryHeroBtn.classList.remove('hidden');
      primaryHeroBtn.querySelector('span').textContent = 'Explore events';
      domainHint.textContent = `Signed in as ${state.user.email}`;
    }
  } else {
    const derived = deriveEventState(heroEv, Date.now());
    const badgeInfo = formatStatusLabel(derived);

    $('hero-status-row').classList.remove('hidden');
    $('landing-countdown').classList.remove('hidden');

    $('landing-title').textContent = heroEv.name;
    $('landing-tagline').textContent = heroEv.tagline || 'Google Developer Groups on Campus';
    const dateText = formatEventDateRange(heroEv.startAt, heroEv.endAt);
    $('landing-meta').textContent = [dateText, heroEv.venue].filter(Boolean).join(' · ');

    const lifecycleBadge = $('hero-lifecycle-badge');
    lifecycleBadge.textContent = derived.lifecycle === 'ongoing' ? 'Ongoing Now' : 'Upcoming';
    lifecycleBadge.className = `status-ribbon ${derived.lifecycle === 'ongoing' ? 'status-ongoing' : 'status-registered'}`;

    const spotsChip = $('hero-spots-chip');
    spotsChip.textContent = formatSpotsSummary(derived);
    spotsChip.classList.remove('hidden');

    const regChip = $('hero-reg-chip');
    regChip.textContent = formatRegBadgeText(derived);
    regChip.classList.remove('hidden');

    // Preview ticket card
    $('preview-event-name').textContent = heroEv.name;
    $('preview-event-venue').textContent = heroEv.venue || '';
    $('preview-holder-name').textContent = state.user?.displayName || 'Your Name';
    const prevRibbon = $('preview-status-ribbon');
    const existingReg = state.user ? getRegistrationForEvent(heroEv.id) : null;
    if (existingReg) {
      prevRibbon.textContent = existingReg.status === 'checked_in' ? 'Checked In' : 'Registered';
      prevRibbon.className = `status-ribbon ${existingReg.status === 'checked_in' ? 'status-checkedin' : 'status-registered'}`;
    } else {
      prevRibbon.textContent = badgeInfo.text;
      prevRibbon.className = `status-ribbon ${badgeInfo.cls}`;
    }

    if (!state.user) {
      signInStack.classList.remove('hidden');
      primaryHeroBtn.classList.add('hidden');
      detailsBtn.classList.remove('hidden');
      domainHint.textContent = APP_CONFIG.allowedEmailDomain
        ? `Sign in with your @${APP_CONFIG.allowedEmailDomain} Google account to claim passes.`
        : 'Sign in once with your Google account to register or manage events.';
    } else {
      signInStack.classList.add('hidden');
      primaryHeroBtn.classList.remove('hidden');
      detailsBtn.classList.remove('hidden');
      domainHint.textContent = `Signed in as ${state.user.email}`;

      if (existingReg) {
        primaryHeroBtn.querySelector('span').textContent = 'View my pass';
      } else if (derived.canRegister) {
        primaryHeroBtn.querySelector('span').textContent = 'Register now';
      } else {
        primaryHeroBtn.querySelector('span').textContent = 'View event details';
      }
    }

    // Hero carousel controls (Ongoing & Upcoming only)
    const controls = $('hero-carousel-controls');
    const switcher = $('hero-switcher');
    switcher.innerHTML = '';
    if (heroList.length > 1) {
      controls.classList.remove('hidden');
      heroList.forEach((ev, idx) => {
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = `hero-dot-btn${idx === state.heroIndex ? ' active' : ''}`;
        dot.setAttribute('aria-label', `Feature ${ev.name}`);
        dot.addEventListener('click', () => {
          state.heroIndex = idx;
          renderDiscoverView();
        });
        switcher.appendChild(dot);
      });
    } else {
      controls.classList.add('hidden');
    }

    updateHeroCountdown();
  }

  // Shelves below Hero: ONLY Ongoing Now and Upcoming Events (no Popular / Recently Announced)
  const shelvesWrap = $('discover-shelves');
  shelvesWrap.innerHTML = '';
  const shelves = [
    { title: 'Ongoing Now', items: ranked.ongoing },
    { title: 'Upcoming Events', items: ranked.upcoming.slice(0, 6) }
  ];

  for (const shelf of shelves) {
    if (!shelf.items || shelf.items.length === 0) continue;
    const sec = document.createElement('section');
    const head = document.createElement('div');
    head.className = 'shelf-header';
    const h2 = document.createElement('h2');
    h2.className = 'shelf-title';
    h2.textContent = shelf.title;
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'ghost-btn';
    moreBtn.textContent = 'See all';
    moreBtn.addEventListener('click', () => openStudentView('explore'));
    head.append(h2, moreBtn);

    const grid = document.createElement('div');
    grid.className = 'events-grid';
    shelf.items.forEach((ev) => grid.appendChild(buildEventCard(ev)));
    sec.append(head, grid);
    shelvesWrap.appendChild(sec);
  }
}

function buildEventCard(ev) {
  const derived = deriveEventState(ev, Date.now());
  const badge = formatStatusLabel(derived);
  const existingReg = state.user ? getRegistrationForEvent(ev.id) : null;

  const card = document.createElement('article');
  card.className = 'event-card';

  const bar = document.createElement('div');
  bar.className = 'ticket-dna-bar';

  const body = document.createElement('div');
  body.className = 'event-card-body';

  const badges = document.createElement('div');
  badges.className = 'event-card-badges';

  const statusSpan = document.createElement('span');
  statusSpan.className = `status-ribbon ${badge.cls}`;
  statusSpan.textContent = badge.text;
  badges.appendChild(statusSpan);

  // Show separate registration state pill if ongoing/upcoming has closed/full/soon reg
  if ((derived.lifecycle === 'ongoing' || derived.lifecycle === 'upcoming') && derived.registrationState !== 'open') {
    const regStateSpan = document.createElement('span');
    regStateSpan.className = `status-ribbon ${derived.registrationState === 'opens_soon' ? 'status-soon' : 'status-closed'}`;
    regStateSpan.textContent = formatRegBadgeText(derived);
    badges.appendChild(regStateSpan);
  }

  if (existingReg) {
    const regPill = document.createElement('span');
    regPill.className = `status-ribbon ${existingReg.status === 'checked_in' ? 'status-checkedin' : 'status-registered'}`;
    regPill.textContent = existingReg.status === 'checked_in' ? 'Checked In' : 'My Pass';
    badges.appendChild(regPill);
  }

  const title = document.createElement('h3');
  title.className = 'event-card-title';
  title.textContent = ev.name;

  const meta = document.createElement('p');
  meta.className = 'event-card-meta';
  meta.textContent = [
    formatEventDateRange(ev.startAt, ev.endAt),
    ev.venue
  ].filter(Boolean).join(' · ');

  const desc = document.createElement('p');
  desc.className = 'muted-text';
  desc.style.margin = '0';
  desc.style.fontSize = '0.88rem';
  const rawDesc = ev.tagline || ev.description || '';
  desc.textContent = rawDesc.length > 96 ? `${rawDesc.slice(0, 96)}…` : rawDesc;

  const footer = document.createElement('div');
  footer.className = 'event-card-footer';

  const spots = document.createElement('span');
  spots.className = 'event-spots-text';
  spots.textContent = formatSpotsSummary(derived);

  const cta = document.createElement('button');
  cta.type = 'button';
  cta.className = existingReg ? 'pill-btn' : 'secondary-btn';
  cta.style.minHeight = '38px';
  cta.style.fontSize = '0.82rem';
  cta.textContent = existingReg ? 'Open Pass' : (derived.canRegister ? 'Register' : 'Details');
  cta.addEventListener('click', () => {
    if (existingReg) openDigitalPass(ev.id);
    else openEventDetail(ev.id);
  });

  footer.append(spots, cta);
  body.append(badges, title, meta);
  if (rawDesc) body.appendChild(desc);
  body.appendChild(footer);
  card.append(bar, body);

  return card;
}

function renderExploreView() {
  const ranked = rankEventsForDiscovery(state.publishedEvents, Date.now()).allPublished;
  const q = (state.exploreSearch || '').trim().toLowerCase();
  const filter = state.exploreFilter;

  const filtered = ranked.filter((ev) => {
    const derived = ev._derived;
    if (filter === 'upcoming' && derived.lifecycle !== 'upcoming') return false;
    if (filter === 'ongoing' && derived.lifecycle !== 'ongoing') return false;
    if (filter === 'open' && !derived.canRegister) return false;
    if (filter === 'closed' && derived.registrationState !== 'full' && derived.registrationState !== 'closed') return false;
    if (filter === 'completed' && derived.lifecycle !== 'completed') return false;

    if (!q) return true;
    return (
      (ev.name || '').toLowerCase().includes(q) ||
      (ev.venue || '').toLowerCase().includes(q) ||
      (ev.tagline || '').toLowerCase().includes(q) ||
      (ev.description || '').toLowerCase().includes(q)
    );
  });

  const grid = $('explore-grid');
  grid.innerHTML = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'center-card';
    empty.style.gridColumn = '1 / -1';
    const h = document.createElement('h3');
    h.textContent = q || filter !== 'all' ? 'No matching events' : 'No published events yet';
    const p = document.createElement('p');
    p.className = 'muted-text';
    p.textContent = q || filter !== 'all'
      ? 'Try clearing your search or switching event filters.'
      : 'Check back soon for upcoming GDGC sessions and workshops.';
    empty.append(h, p);
    grid.appendChild(empty);
    return;
  }

  filtered.forEach((ev) => grid.appendChild(buildEventCard(ev)));
}

function openEventDetail(eventId) {
  state.selectedEventId = eventId;
  state.confirmActionKey = null;
  openStudentView('event-detail');
}

function renderEventDetailView() {
  const ev = findEventById(state.selectedEventId);
  if (!ev) {
    openStudentView('explore');
    return;
  }

  const nowMs = Date.now();
  const derived = deriveEventState(ev, nowMs);
  const badge = formatStatusLabel(derived);
  const regCountdown = getRegistrationCountdownTarget(ev, nowMs);
  const existingReg = state.user ? getRegistrationForEvent(ev.id) : null;

  const badgesWrap = $('detail-badges');
  badgesWrap.innerHTML = '';
  const b1 = document.createElement('span');
  b1.className = `status-ribbon ${badge.cls}`;
  b1.textContent = badge.text;
  badgesWrap.appendChild(b1);

  if ((derived.lifecycle === 'ongoing' || derived.lifecycle === 'upcoming') && derived.registrationState !== 'open') {
    const regBadge = document.createElement('span');
    regBadge.className = `status-ribbon ${derived.registrationState === 'opens_soon' ? 'status-soon' : 'status-closed'}`;
    regBadge.textContent = formatRegBadgeText(derived);
    badgesWrap.appendChild(regBadge);
  }

  if (existingReg) {
    const b2 = document.createElement('span');
    b2.className = `status-ribbon ${existingReg.status === 'checked_in' ? 'status-checkedin' : 'status-registered'}`;
    b2.textContent = existingReg.status === 'checked_in' ? 'Checked In' : 'Registered';
    badgesWrap.appendChild(b2);
  }

  $('detail-title').textContent = ev.name;
  $('detail-tagline').textContent = ev.tagline || '';
  $('detail-datetime').textContent = formatEventDateRange(ev.startAt, ev.endAt);
  $('detail-venue').textContent = ev.venue || 'TBA';
  $('detail-availability').textContent = formatSpotsSummary(derived);

  const regStart = toJsDate(ev.registrationStart);
  const regEnd = toJsDate(ev.registrationEnd);
  let regWindowStr = ev.registrationOpen === false ? 'Closed by organizer' : 'Open until event ends';
  if (regStart && regEnd) {
    regWindowStr = `${formatEventDate(regStart)} – ${formatEventDate(regEnd)}`;
  } else if (regStart) {
    regWindowStr = `Opens ${formatEventDate(regStart)}`;
  } else if (regEnd) {
    regWindowStr = `Closes ${formatEventDate(regEnd)}`;
  }
  if (regCountdown.active && regCountdown.target) {
    const cd = getCountdownParts(regCountdown.target, nowMs);
    regWindowStr += ` (${regCountdown.label} ${cd.days}d ${cd.hours}h ${cd.mins}m)`;
  }
  $('detail-reg-window').textContent = regWindowStr;

  const capWrap = $('detail-capacity-wrap');
  if (derived.capacity !== null) {
    capWrap.classList.remove('hidden');
    const pct = Math.min(100, Math.round((derived.registeredCount / derived.capacity) * 100));
    $('detail-capacity-fill').style.width = `${pct}%`;
  } else {
    capWrap.classList.add('hidden');
  }

  $('detail-description').textContent = ev.description || 'Details will be shared by the GDGC organizing team.';

  const primaryBtn = $('btn-detail-primary');
  const cancelBtn = $('btn-detail-cancel');
  const noteEl = $('detail-status-note');
  noteEl.classList.add('hidden');
  cancelBtn.classList.add('hidden');
  primaryBtn.disabled = false;

  if (existingReg) {
    primaryBtn.textContent = 'View my pass';
    if (existingReg.status === 'registered' && derived.lifecycle !== 'completed') {
      cancelBtn.classList.remove('hidden');
      cancelBtn.textContent = state.confirmActionKey === `cancel:${ev.id}`
        ? 'Confirm cancel'
        : 'Cancel registration';
    }
  } else if (!state.user) {
    if (derived.canRegister) {
      primaryBtn.textContent = 'Sign in with Google to Register';
    } else {
      primaryBtn.textContent = formatRegBadgeText(derived);
      primaryBtn.disabled = true;
      noteEl.textContent = explainUnavailableReason(ev, derived);
      noteEl.classList.remove('hidden');
    }
  } else if (derived.canRegister) {
    primaryBtn.textContent = 'Register now';
  } else {
    primaryBtn.textContent = formatRegBadgeText(derived);
    primaryBtn.disabled = true;
    noteEl.textContent = explainUnavailableReason(ev, derived);
    noteEl.classList.remove('hidden');
  }
}

function explainUnavailableReason(ev, derived) {
  if (derived.lifecycle === 'completed') return 'This event has already ended.';
  if (derived.registrationState === 'full') return 'All available seats for this event have been claimed.';
  if (derived.registrationState === 'opens_soon') {
    const start = formatEventDate(ev.registrationStart);
    return start ? `Registrations open on ${start}.` : 'Registrations have not opened yet.';
  }
  const regEnd = toJsDate(ev.registrationEnd);
  if (regEnd && Date.now() > regEnd.getTime()) {
    return `Registrations closed on ${formatEventDate(regEnd)}.`;
  }
  return 'Registrations are currently closed for this event.';
}

async function handleDetailPrimaryAction() {
  const ev = findEventById(state.selectedEventId);
  if (!ev) return;

  const existingReg = state.user ? getRegistrationForEvent(ev.id) : null;
  if (existingReg) {
    openDigitalPass(ev.id);
    return;
  }

  if (!state.user) {
    state.intendedRole = 'student';
    $('btn-topbar-signin').click();
    return;
  }

  const derived = deriveEventState(ev, Date.now());
  if (!derived.canRegister) return;

  prepareRegistrationForm(ev);
  openStudentView('register');
}

async function handleCancelRegistrationClick() {
  const ev = findEventById(state.selectedEventId);
  if (!ev || !state.user) return;
  const key = `cancel:${ev.id}`;
  if (state.confirmActionKey !== key) {
    state.confirmActionKey = key;
    clearTimeout(state.confirmActionTimer);
    state.confirmActionTimer = setTimeout(() => {
      state.confirmActionKey = null;
      renderEventDetailView();
    }, 3500);
    renderEventDetailView();
    return;
  }

  state.confirmActionKey = null;
  clearTimeout(state.confirmActionTimer);
  const btn = $('btn-detail-cancel');
  btn.disabled = true;
  try {
    await cancelEventRegistration(ev.id, state.user.uid);
    announceSr(`Registration cancelled for ${ev.name}.`);
    showAlert(`Your registration for ${ev.name} has been cancelled.`);
  } catch (err) {
    showAlert(err?.message || 'Could not cancel registration.');
  } finally {
    btn.disabled = false;
  }
}

function renderMyPassesView() {
  const container = $('my-passes-container');
  container.innerHTML = '';

  if (state.myRegistrations.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'center-card';
    const h = document.createElement('h3');
    h.textContent = 'No passes yet';
    const p = document.createElement('p');
    p.className = 'muted-text';
    p.textContent = 'Explore upcoming GDGC events and register to claim your rotating digital pass.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary-btn';
    btn.textContent = 'Explore Events';
    btn.addEventListener('click', () => openStudentView('explore'));
    empty.append(h, p, btn);
    container.appendChild(empty);
    return;
  }

  const nowMs = Date.now();
  const groups = { ongoing: [], upcoming: [], past: [] };

  for (const reg of state.myRegistrations) {
    const ev = findEventById(reg.eventId);
    const derived = ev ? deriveEventState(ev, nowMs) : { lifecycle: 'upcoming' };
    const entry = { reg, ev, derived };
    if (derived.lifecycle === 'ongoing') groups.ongoing.push(entry);
    else if (derived.lifecycle === 'completed' || derived.lifecycle === 'archived') groups.past.push(entry);
    else groups.upcoming.push(entry);
  }

  const sections = [
    { label: 'Ongoing', items: groups.ongoing },
    { label: 'Upcoming', items: groups.upcoming },
    { label: 'Past', items: groups.past }
  ];

  for (const sec of sections) {
    if (sec.items.length === 0) continue;
    const block = document.createElement('div');
    const h2 = document.createElement('h2');
    h2.className = 'shelf-title';
    h2.style.marginBottom = '12px';
    h2.textContent = sec.label;
    block.appendChild(h2);

    const list = document.createElement('div');
    list.className = 'overview-events-list';

    for (const { reg, ev } of sec.items) {
      const card = document.createElement('div');
      card.className = 'pass-item-card';

      const info = document.createElement('div');
      info.className = 'pass-item-info';

      const status = document.createElement('span');
      status.className = `status-ribbon ${reg.status === 'checked_in' ? 'status-checkedin' : 'status-registered'}`;
      status.textContent = reg.status === 'checked_in' ? 'Checked In' : 'Registered';

      const title = document.createElement('h3');
      title.textContent = ev?.name || reg.eventId;

      const meta = document.createElement('p');
      meta.className = 'muted-text';
      meta.style.margin = '0';
      meta.style.fontSize = '0.86rem';
      const dateStr = ev ? formatEventDateRange(ev.startAt, ev.endAt) : '';
      meta.textContent = [dateStr, ev?.venue, `Roll ${reg.rollNumber}`].filter(Boolean).join(' · ');

      info.append(status, title, meta);

      const actions = document.createElement('div');
      actions.className = 'org-event-actions';

      const detailsBtn = document.createElement('button');
      detailsBtn.type = 'button';
      detailsBtn.className = 'ghost-btn';
      detailsBtn.textContent = 'Event details';
      detailsBtn.addEventListener('click', () => openEventDetail(reg.eventId));

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'primary-btn';
      openBtn.textContent = 'Open Pass';
      openBtn.addEventListener('click', () => openDigitalPass(reg.eventId));

      actions.append(detailsBtn, openBtn);
      card.append(info, actions);
      list.appendChild(card);
    }

    block.appendChild(list);
    container.appendChild(block);
  }
}

function renderAccountView() {
  if (!state.user) return;
  const avatar = $('account-avatar');
  if (state.user.photoURL) {
    avatar.src = state.user.photoURL;
    avatar.classList.remove('hidden');
  } else {
    avatar.classList.add('hidden');
  }
  $('account-name').textContent = state.user.displayName || 'GDGC Member';
  $('account-email').textContent = state.user.email || '';

  const total = state.myRegistrations.length;
  const checked = state.myRegistrations.filter((r) => r.status === 'checked_in').length;
  $('account-reg-count').textContent = String(total);
  $('account-in-count').textContent = String(checked);

  const dl = $('account-profile-dl');
  const latest = state.myRegistrations[0];
  if (latest) {
    dl.classList.remove('hidden');
    dl.innerHTML = '';
    const rows = [
      ['Saved Name', latest.name],
      ['Roll Number', latest.rollNumber],
      ['Branch', latest.branch],
      ['Year', latest.year]
    ];
    for (const [k, v] of rows) {
      const row = document.createElement('div');
      row.className = 'review-row';
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v || '—';
      row.append(dt, dd);
      dl.appendChild(row);
    }
  } else {
    dl.classList.add('hidden');
  }
}

function updateHeroCountdown() {
  const heroEv = getCurrentHeroEvent();
  if (!heroEv) return;

  const nowMs = Date.now();
  const { target, label, active } = getRegistrationCountdownTarget(heroEv, nowMs);
  const captionEl = $('hero-countdown-caption');
  if (captionEl) {
    captionEl.textContent = label;
    captionEl.classList.remove('hidden');
  }

  const cd = active && target
    ? getCountdownParts(target, nowMs)
    : { days: '00', hours: '00', mins: '00', secs: '00' };

  $('cd-days').textContent = cd.days;
  $('cd-hours').textContent = cd.hours;
  $('cd-mins').textContent = cd.mins;
  $('cd-secs').textContent = cd.secs;
}

function startHeroCountdown() {
  updateHeroCountdown();
  clearInterval(state.countdownTimer);
  state.countdownTimer = setInterval(updateHeroCountdown, 1000);
}

// ============================================================================
// Registration Flow (Event-Bound + Pre-filled from Prior Profile)
// ============================================================================
function bindRegistrationEvents() {
  renderChoiceChips('chips-branch', APP_CONFIG.branches, (val) => {
    state.regData.branch = val;
    clearRegError();
    updateMiniTicket();
  });

  renderChoiceChips('chips-year', APP_CONFIG.years, (val) => {
    state.regData.year = val;
    clearRegError();
    updateMiniTicket();
  });

  $('input-name').addEventListener('input', (e) => {
    state.regData.name = e.target.value;
    clearRegError();
    updateMiniTicket();
  });

  $('input-roll').addEventListener('input', (e) => {
    state.regData.rollNumber = e.target.value;
    clearRegError();
    updateMiniTicket();
  });

  $('input-phone').addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 10);
    state.regData.phone = e.target.value;
    clearRegError();
  });

  $('btn-reg-back').addEventListener('click', () => {
    if (state.regStep > 0) goToRegStep(state.regStep - 1);
  });

  $('btn-reg-next').addEventListener('click', handleRegNext);

  $('reg-form').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') {
      e.preventDefault();
      if (state.regStep < 5) handleRegNext();
      else submitRegistration();
    }
  });

  $('reg-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitRegistration();
  });
}

function renderChoiceChips(containerId, items, onSelect) {
  const container = $(containerId);
  container.innerHTML = '';
  items.forEach((item) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'choice-chip';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', 'false');
    btn.textContent = item;
    btn.dataset.value = item;
    btn.addEventListener('click', () => {
      container.querySelectorAll('.choice-chip').forEach((c) => {
        c.setAttribute('aria-checked', c === btn ? 'true' : 'false');
      });
      onSelect(item);
    });
    container.appendChild(btn);
  });
}

function syncChipSelection(containerId, value) {
  $(containerId).querySelectorAll('.choice-chip').forEach((c) => {
    c.setAttribute('aria-checked', c.dataset.value === value ? 'true' : 'false');
  });
}

function prepareRegistrationForm(ev) {
  const prior = state.myRegistrations[0] || null;
  state.regStep = 0;
  state.regSubmitting = false;
  state.regData = {
    name: prior?.name || state.user?.displayName || '',
    rollNumber: prior?.rollNumber || '',
    branch: (prior?.branch && APP_CONFIG.branches.includes(prior.branch)) ? prior.branch : (APP_CONFIG.branches[0] || 'CSE'),
    year: (prior?.year && APP_CONFIG.years.includes(prior.year)) ? prior.year : (APP_CONFIG.years[0] || '1st'),
    phone: prior?.phone || ''
  };

  $('mini-event-name').textContent = (ev?.name || 'GDGC EVENT').toUpperCase();
  $('reg-event-subtitle').textContent = `Registering for ${ev?.name || 'this GDGC event'}.`;
  $('input-name').value = state.regData.name;
  $('input-roll').value = state.regData.rollNumber;
  $('input-phone').value = state.regData.phone;
  $('reg-email-chip').textContent = state.user?.email || '';
  $('mini-email').textContent = state.user?.email || '';
  syncChipSelection('chips-branch', state.regData.branch);
  syncChipSelection('chips-year', state.regData.year);

  clearRegError();
  updateMiniTicket();
  goToRegStep(0);
}

function goToRegStep(stepIndex) {
  state.regStep = stepIndex;
  clearRegError();

  document.querySelectorAll('.reg-step').forEach((el, idx) => {
    el.classList.toggle('active', idx === stepIndex);
  });

  const total = 6;
  $('reg-step-label').textContent = `Step ${stepIndex + 1} of ${total}`;
  $('reg-progress-track').setAttribute('aria-valuenow', String(stepIndex + 1));
  $('reg-progress-fill').style.width = `${((stepIndex + 1) / total) * 100}%`;

  $('btn-reg-back').classList.toggle('hidden', stepIndex === 0);
  $('btn-reg-next').classList.toggle('hidden', stepIndex === total - 1);
  $('btn-reg-submit').classList.toggle('hidden', stepIndex !== total - 1);

  if (stepIndex === 5) renderReviewSummary();
  animateRegStep(stepIndex);

  requestAnimationFrame(() => {
    if (stepIndex === 0) $('input-name').focus();
    if (stepIndex === 1) $('input-roll').focus();
    if (stepIndex === 4) $('input-phone').focus();
  });
}

function handleRegNext() {
  if (!validateRegStep(state.regStep)) return;
  if (state.regStep < 5) goToRegStep(state.regStep + 1);
}

function validateRegStep(step) {
  if (step === 0) {
    const res = validateName(state.regData.name);
    if (!res.ok) return showRegError(res.message);
    state.regData.name = res.value;
    return true;
  }
  if (step === 1) {
    const res = validateRollNumber(state.regData.rollNumber);
    if (!res.ok) return showRegError(res.message);
    state.regData.rollNumber = res.value;
    return true;
  }
  if (step === 2) {
    if (!APP_CONFIG.branches.includes(state.regData.branch)) {
      return showRegError('Please select your branch.');
    }
    return true;
  }
  if (step === 3) {
    if (!APP_CONFIG.years.includes(state.regData.year)) {
      return showRegError('Please select your year of study.');
    }
    return true;
  }
  if (step === 4) {
    const res = validatePhone(state.regData.phone);
    if (!res.ok) return showRegError(res.message);
    state.regData.phone = res.value || '';
    return true;
  }
  return true;
}

function showRegError(msg) {
  const el = $('reg-error');
  el.textContent = msg;
  el.classList.remove('hidden');
  return false;
}

function clearRegError() {
  $('reg-error').classList.add('hidden');
}

function updateMiniTicket() {
  $('mini-name').textContent = state.regData.name.trim() || 'Your Name';
  $('mini-roll').textContent = normalizeRollNumber(state.regData.rollNumber) || '—';
  $('mini-branch').textContent = state.regData.branch || '—';
  $('mini-year').textContent = state.regData.year || '—';
}

function renderReviewSummary() {
  const ev = findEventById(state.selectedEventId);
  const rows = [
    ['Event', ev?.name || state.selectedEventId],
    ['Name', state.regData.name.trim()],
    ['Email', state.user?.email || ''],
    ['Roll Number', normalizeRollNumber(state.regData.rollNumber)],
    ['Branch', state.regData.branch],
    ['Year', state.regData.year],
    ['Phone', state.regData.phone || 'Not provided']
  ];
  const dl = $('reg-review-list');
  dl.innerHTML = '';
  for (const [k, v] of rows) {
    const row = document.createElement('div');
    row.className = 'review-row';
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    row.append(dt, dd);
    dl.appendChild(row);
  }
}

async function submitRegistration() {
  if (state.regSubmitting || !state.user || !state.selectedEventId) return;
  for (let s = 0; s <= 4; s++) {
    if (!validateRegStep(s)) {
      goToRegStep(s);
      return;
    }
  }

  state.regSubmitting = true;
  const submitBtn = $('btn-reg-submit');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Creating pass…';

  try {
    const passSeed = generatePassSeed();
    await registerForEvent(
      state.selectedEventId,
      state.user,
      {
        name: state.regData.name,
        rollNumber: state.regData.rollNumber,
        branch: state.regData.branch,
        year: state.regData.year,
        phone: state.regData.phone || null
      },
      passSeed
    );

    // Printing animation ONLY plays after Firestore transaction confirms
    $('printing-overlay').classList.remove('hidden');
    playFeedbackSound('success', APP_CONFIG.soundDefaultEnabled);
    await new Promise((r) => setTimeout(r, 1100));
    $('printing-overlay').classList.add('hidden');
    openDigitalPass(state.selectedEventId);
  } catch (err) {
    const code = err?.code || '';
    const msgLower = String(err?.message || '').toLowerCase();
    const isOffline = !navigator.onLine || code === 'unavailable';

    if (isOffline) {
      showRegError('You appear to be offline. Connect to the internet to complete registration.');
    } else if (code === 'already-registered') {
      openDigitalPass(state.selectedEventId);
    } else if (code === 'duplicate-roll') {
      goToRegStep(1);
      showRegError('This roll number is already registered for this event.');
    } else if (code === 'registration-full') {
      showRegError('This event just reached full capacity.');
    } else if (code === 'registration-closed' || code === 'registration-opens_soon' || code === 'registration-completed') {
      showRegError(err.message || 'Registrations are currently closed for this event.');
    } else if (code === 'permission-denied' || msgLower.includes('permission-denied')) {
      const [latestEv, existing] = await Promise.all([
        fetchEventById(state.selectedEventId).catch(() => null),
        fetchEventOwnRegistration(state.selectedEventId, state.user.uid).catch(() => null)
      ]);
      if (existing) {
        openDigitalPass(state.selectedEventId);
        return;
      }
      if (latestEv) {
        const latestState = deriveEventState(latestEv, Date.now());
        if (!latestState.canRegister) {
          showRegError(explainUnavailableReason(latestEv, latestState));
          return;
        }
      }
      goToRegStep(1);
      showRegError('This roll number is already registered for this event.');
    } else {
      showRegError('Could not complete your registration right now. Please try again.');
    }
  } finally {
    state.regSubmitting = false;
    submitBtn.disabled = false;
    submitBtn.textContent = 'Get my pass';
  }
}

// ============================================================================
// Digital Pass View (Event-Scoped EVT2 Rotating QR, Sheen, Boost, Wake Lock)
// ============================================================================
function bindPassEvents() {
  const card = $('pass-card');
  card.addEventListener('pointermove', (e) => {
    const rect = card.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 100;
    const y = ((e.clientY - rect.top) / rect.height) * 100;
    card.style.setProperty('--holo-x', `${x.toFixed(1)}%`);
    card.style.setProperty('--holo-y', `${y.toFixed(1)}%`);
  });

  if (typeof DeviceOrientationEvent !== 'undefined') {
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      $('btn-enable-tilt').classList.remove('hidden');
      $('btn-enable-tilt').addEventListener('click', async () => {
        try {
          const perm = await DeviceOrientationEvent.requestPermission();
          if (perm === 'granted') {
            attachDeviceTiltListener();
            $('btn-enable-tilt').classList.add('hidden');
          }
        } catch {
          $('btn-enable-tilt').classList.add('hidden');
        }
      });
    } else {
      attachDeviceTiltListener();
    }
  }

  $('btn-boost-brightness').addEventListener('click', openBoostModal);
  $('btn-close-boost').addEventListener('click', closeBoostModal);

  $('btn-add-calendar').addEventListener('click', () => {
    const ev = findEventById(state.activePassEventId);
    if (ev) downloadEventIcs(ev);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !$('view-pass').classList.contains('hidden')) {
      requestWakeLock();
    }
  });
}

function downloadEventIcs(ev) {
  const ics = buildIcsContent({
    name: ev.name,
    tagline: ev.tagline,
    date: ev.startAt,
    venue: ev.venue
  });
  const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${(ev.name || 'gdgc-event').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function attachDeviceTiltListener() {
  window.addEventListener('deviceorientation', (e) => {
    if (e.gamma === null || e.beta === null) return;
    const x = Math.max(0, Math.min(100, ((e.gamma + 45) / 90) * 100));
    const y = Math.max(0, Math.min(100, (e.beta / 90) * 100));
    $('pass-card').style.setProperty('--holo-x', `${x.toFixed(1)}%`);
    $('pass-card').style.setProperty('--holo-y', `${y.toFixed(1)}%`);
  });
}

function openDigitalPass(eventId) {
  state.activePassEventId = eventId;
  const reg = getRegistrationForEvent(eventId);
  if (!reg) {
    openEventDetail(eventId);
    return;
  }
  renderPassView(reg);
  openStudentView('pass');
}

function renderPassView(reg) {
  const ev = findEventById(reg.eventId);
  const dateText = ev ? formatEventDateRange(ev.startAt, ev.endAt) : '';

  $('pass-event-name').textContent = ev?.name || reg.eventId;
  $('pass-event-details').textContent = [dateText, ev?.venue].filter(Boolean).join(' · ');
  $('pass-holder-name').textContent = reg.name;
  $('pass-holder-email').textContent = reg.email;
  $('pass-roll').textContent = reg.rollNumber;
  $('pass-branch').textContent = reg.branch;
  $('pass-year').textContent = reg.year;
  $('boost-student-name').textContent = `${reg.name} · ${reg.rollNumber}`;

  const avatar = $('pass-avatar');
  if (reg.photoURL) {
    avatar.src = reg.photoURL;
    avatar.classList.remove('hidden');
  } else {
    avatar.classList.add('hidden');
  }

  const ribbon = $('pass-status-ribbon');
  const isCheckedIn = reg.status === 'checked_in';
  ribbon.textContent = isCheckedIn ? 'Checked In' : 'Registered';
  ribbon.classList.toggle('status-checkedin', isCheckedIn);
  ribbon.classList.toggle('status-registered', !isCheckedIn);

  $('pass-qr-state').classList.toggle('hidden', isCheckedIn);
  $('pass-checkedin-state').classList.toggle('hidden', !isCheckedIn);

  if (isCheckedIn) {
    stopQrTicker();
    closeBoostModal();
    const timeText = formatTimeHHMM(reg.checkedInAt || new Date());
    $('pass-checkedin-time').textContent = `at ${timeText}`;
    $('btn-boost-brightness').classList.add('hidden');
  } else {
    $('btn-boost-brightness').classList.remove('hidden');
    startQrTicker(reg);
    requestWakeLock();
  }
}

function triggerCheckInMoment(reg, ev) {
  const timeText = formatTimeHHMM(reg.checkedInAt || new Date());
  announceSr(`Checked in at ${timeText}. Enjoy ${ev?.name || 'the event'}.`);

  const badge = $('pass-stamp-badge');
  badge.classList.remove('slam-anim');
  void badge.offsetWidth;
  badge.classList.add('slam-anim');

  vibratePattern([70, 45, 130]);
  playFeedbackSound('checkin', APP_CONFIG.soundDefaultEnabled);

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reducedMotion && typeof window.confetti === 'function') {
    window.confetti({
      particleCount: 90,
      spread: 74,
      origin: { y: 0.62 },
      colors: ['#4285F4', '#EA4335', '#FBBC04', '#34A853']
    });
  }
}

function startQrTicker(reg) {
  const key = `${reg.eventId}:${reg.uid}:${reg.passSeed}`;
  if (state.qrTicker && state.qrActiveKey === key) return;
  stopQrTicker();
  state.qrActiveKey = key;
  state.lastQrWindow = null;

  const ringEl = $('qr-ring-progress');
  const perimeter = typeof ringEl.getTotalLength === 'function' ? ringEl.getTotalLength() : 790;
  ringEl.style.strokeDasharray = String(perimeter);

  const tick = async () => {
    const step = APP_CONFIG.qrRotationSeconds || 30;
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const win = getTimeWindow(nowSec, step);
    const remaining = getSecondsRemainingInWindow(nowMs, step);

    $('qr-seconds-left').textContent = String(Math.ceil(remaining));
    $('boost-seconds-left').textContent = String(Math.ceil(remaining));

    const ratio = remaining / step;
    ringEl.style.strokeDashoffset = String(perimeter * (1 - ratio));

    if (win !== state.lastQrWindow) {
      state.lastQrWindow = win;
      try {
        const token = await computeTotpToken(reg.passSeed, nowSec, step);
        const payload = formatEventQrPayload(reg.eventId, reg.uid, token);
        state.lastQrPayload = payload;
        $('qr-token-preview').textContent = token.toUpperCase();
        renderQrInto($('qr-code-target'), payload, 0);
        pulseQrRotation();
        if (!$('boost-modal').classList.contains('hidden')) {
          renderQrInto($('boost-qr-target'), payload, 4);
        }
      } catch {
        $('qr-token-preview').textContent = 'ERR';
      }
    }
  };

  tick();
  state.qrTicker = setInterval(tick, 250);
}

function stopQrTicker() {
  state.qrActiveKey = null;
  if (state.qrTicker) {
    clearInterval(state.qrTicker);
    state.qrTicker = null;
  }
}

function renderQrInto(container, payload, margin = 0) {
  if (typeof window.qrcode !== 'function') {
    container.textContent = payload;
    return;
  }
  const qr = window.qrcode(0, 'M');
  qr.addData(payload);
  qr.make();
  container.innerHTML = qr.createSvgTag({
    cellSize: 6,
    margin,
    scalable: true,
    alt: 'Event pass QR code'
  });
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
      });
    }
  } catch {
    // Wake Lock unsupported or denied
  }
}

function releaseWakeLock() {
  if (state.wakeLock) {
    state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }
}

function openBoostModal() {
  const reg = getRegistrationForEvent(state.activePassEventId);
  if (!reg || reg.status === 'checked_in') return;
  $('boost-modal').classList.remove('hidden');
  if (state.lastQrPayload) {
    renderQrInto($('boost-qr-target'), state.lastQrPayload, 4);
  }
  requestWakeLock();
}

function closeBoostModal() {
  $('boost-modal').classList.add('hidden');
}

// ============================================================================
// Organizer Portal (Overview, Drafts/Published, Scanner, Catalogue, Monitor)
// ============================================================================
function bindOrganizerEvents() {
  document.querySelectorAll('.org-tab').forEach((tab) => {
    tab.addEventListener('click', () => activateOrganizerTab(tab.dataset.tab));
  });

  $('org-events-subtab-drafts').addEventListener('click', () => switchOrgEventsSubtab('draft'));
  $('org-events-subtab-published').addEventListener('click', () => switchOrgEventsSubtab('published'));

  $('org-event-select').addEventListener('change', (e) => {
    state.selectedOrganizerEventId = e.target.value;
    resetCataloguePagination();
    ensureOrgEventSubscription();
    if (state.organizerTab === 'scanner') {
      stopScanner();
      startScanner();
    }
    if (state.organizerTab === 'search') {
      loadCataloguePage(true);
    }
    renderOrganizerViews();
  });

  $('btn-overview-create').addEventListener('click', () => {
    activateOrganizerTab('events');
    switchOrgEventsSubtab('draft');
    openEventEditor(null);
  });
  $('btn-open-create-event').addEventListener('click', () => openEventEditor(null));
  $('btn-close-editor').addEventListener('click', closeEventEditor);
  $('btn-save-draft').addEventListener('click', () => handleSaveEvent('draft'));
  $('event-editor-form').addEventListener('submit', (e) => {
    e.preventDefault();
    handleSaveEvent('published');
  });

  $('btn-close-restart-reg').addEventListener('click', closeRestartRegModal);
  document.querySelectorAll('.restart-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hours = Number(btn.dataset.hours || 24);
      const target = new Date(Date.now() + hours * 3600 * 1000);
      $('restart-reg-end-input').value = toDatetimeLocalValue(target);
      $('restart-reg-error').classList.add('hidden');
    });
  });
  $('btn-confirm-restart-reg').addEventListener('click', handleConfirmRestartReg);

  $('btn-retry-camera').addEventListener('click', () => startScanner());
  $('btn-goto-search').addEventListener('click', () => activateOrganizerTab('search'));
  $('btn-scanner-search-jump').addEventListener('click', () => activateOrganizerTab('search'));

  $('btn-scanner-pause').addEventListener('click', () => {
    state.scannerPaused = !state.scannerPaused;
    updateScannerPauseBtnUi();
  });

  $('btn-torch').addEventListener('click', toggleTorch);
  $('btn-export-csv').addEventListener('click', exportRegistrationsCsv);

  bindCatalogueFilterEvents();
}

function switchOrgEventsSubtab(subtab) {
  state.orgEventsSubtab = subtab;
  $('org-events-subtab-drafts').classList.toggle('active', subtab === 'draft');
  $('org-events-subtab-drafts').setAttribute('aria-selected', String(subtab === 'draft'));
  $('org-events-subtab-published').classList.toggle('active', subtab === 'published');
  $('org-events-subtab-published').setAttribute('aria-selected', String(subtab === 'published'));
  renderOrganizerEventsList();
}

function activateOrganizerTab(tabName) {
  state.organizerTab = tabName;
  document.querySelectorAll('.org-tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  ['overview', 'events', 'scanner', 'search', 'dashboard'].forEach((name) => {
    const panel = $(`org-panel-${name}`);
    const active = name === tabName;
    panel.classList.toggle('hidden', !active);
    panel.classList.toggle('active', active);
  });

  const needsContextBar = tabName === 'scanner' || tabName === 'search' || tabName === 'dashboard';
  $('org-context-bar').classList.toggle('hidden', !needsContextBar);

  syncOrganizerEventSelector();
  ensureOrgEventSubscription();

  if (tabName === 'scanner') {
    startScanner();
  } else {
    stopScanner();
  }
  if (tabName === 'search') {
    loadCataloguePage(true);
  }
  renderOrganizerViews();
  animateTabEnter(tabName);
}

function syncOrganizerEventSelector() {
  const select = $('org-event-select');
  const events = state.allEvents;
  const allowAll = state.organizerTab === 'dashboard';

  if (!state.selectedOrganizerEventId || (state.selectedOrganizerEventId === '__all__' && !allowAll)) {
    state.selectedOrganizerEventId = events[0]?.id || (allowAll ? '__all__' : '');
  }
  if (state.selectedOrganizerEventId && state.selectedOrganizerEventId !== '__all__' && !events.some((e) => e.id === state.selectedOrganizerEventId)) {
    state.selectedOrganizerEventId = events[0]?.id || '';
  }

  select.innerHTML = '';
  if (allowAll) {
    const allOpt = document.createElement('option');
    allOpt.value = '__all__';
    allOpt.textContent = 'All Events (Platform-wide)';
    select.appendChild(allOpt);
  }
  for (const ev of events) {
    const opt = document.createElement('option');
    opt.value = ev.id;
    opt.textContent = `${ev.name} (${ev.status})`;
    select.appendChild(opt);
  }
  if (events.length === 0 && !allowAll) {
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = 'No events yet — create one in Events tab';
    select.appendChild(emptyOpt);
  }

  select.value = state.selectedOrganizerEventId || '';
}

function ensureOrgEventSubscription() {
  const targetId = state.selectedOrganizerEventId;
  if (!targetId || targetId === '__all__') {
    detachOrgEventListener();
    state.eventRegistrations = [];
    return;
  }
  if (state.subscribedOrgEventId === targetId) return;

  detachOrgEventListener();
  state.subscribedOrgEventId = targetId;
  state.eventRegistrations = state.registrationsByEvent[targetId] || [];

  state.unsubOrgEventRegs = subscribeEventRegistrations(
    targetId,
    (list) => {
      state.eventRegistrations = list;
      state.registrationsByEvent[targetId] = list;
      renderOrganizerViews();
      if (state.organizerTab === 'search' && !state.catalogue.serverHandled) {
        renderCatalogueFromState();
      }
    },
    (err) => {
      showAlert(`Event registrations sync error: ${err?.message || 'permission denied'}`);
    }
  );

  // Isolated 3-hour sliding window listener for Recent Check-Ins (max 10, newest first)
  state.unsubRecentCheckIns = subscribeRecentCheckIns(
    targetId,
    (recentList) => {
      state.recentCheckIns = recentList;
      renderRecentCheckIns();
    },
    () => {
      state.recentCheckIns = filterRecentCheckInsWindow(state.eventRegistrations, Date.now());
      renderRecentCheckIns();
    }
  );
}

function renderOrganizerViews() {
  if (!state.isOrganizer) return;
  renderOrganizerOverview();
  renderOrganizerEventsList();
  renderDashboard();
}

// --- Overview ---
function renderOrganizerOverview() {
  const stats = aggregatePlatformStats(state.allEvents, state.registrationsByEvent, Date.now());
  $('ov-published').textContent = String(stats.publishedCount);
  $('ov-active').textContent = String(stats.upcomingCount + stats.ongoingCount);
  $('ov-registrations').textContent = String(stats.totalRegistrations);
  $('ov-checkins').textContent = String(stats.totalCheckIns);

  const container = $('overview-events-list');
  container.innerHTML = '';

  if (state.allEvents.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-text';
    p.textContent = 'No events yet. Click "+ Create Event" to publish your first GDGC event.';
    container.appendChild(p);
    return;
  }

  for (const item of stats.perEvent) {
    const row = document.createElement('div');
    row.className = 'org-event-card';

    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = item.name;
    const meta = document.createElement('p');
    meta.className = 'muted-text';
    meta.style.margin = '4px 0 0';
    meta.style.fontSize = '0.84rem';
    meta.textContent = `${item.lifecycle.toUpperCase()} · ${item.registrations}${item.capacity ? ` / ${item.capacity}` : ''} registered`;
    info.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 'org-event-actions';

    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'pill-btn';
    scanBtn.textContent = 'Scan';
    scanBtn.addEventListener('click', () => {
      state.selectedOrganizerEventId = item.eventId;
      activateOrganizerTab('scanner');
    });

    const catBtn = document.createElement('button');
    catBtn.type = 'button';
    catBtn.className = 'ghost-btn';
    catBtn.textContent = 'Catalogue';
    catBtn.addEventListener('click', () => {
      state.selectedOrganizerEventId = item.eventId;
      activateOrganizerTab('search');
    });

    const monBtn = document.createElement('button');
    monBtn.type = 'button';
    monBtn.className = 'ghost-btn';
    monBtn.textContent = 'Monitor';
    monBtn.addEventListener('click', () => {
      state.selectedOrganizerEventId = item.eventId;
      activateOrganizerTab('dashboard');
    });

    actions.append(scanBtn, catBtn, monBtn);
    row.append(info, actions);
    container.appendChild(row);
  }
}

// --- Events Management (Drafts vs Published, Restart Reg, Archive) ---
function openEventEditor(ev) {
  state.editingEventId = ev ? ev.id : null;
  $('event-editor-title').textContent = ev ? `Edit: ${ev.name}` : 'Create New Event';
  $('ev-name').value = ev?.name || '';
  $('ev-tagline').value = ev?.tagline || '';
  $('ev-description').value = ev?.description || '';
  $('ev-venue').value = ev?.venue || '';
  $('ev-capacity').value = (typeof ev?.capacity === 'number') ? String(ev.capacity) : '';
  $('ev-start').value = ev?.startAt ? toDatetimeLocalValue(ev.startAt) : '';
  $('ev-end').value = ev?.endAt ? toDatetimeLocalValue(ev.endAt) : '';
  $('ev-reg-start').value = ev?.registrationStart ? toDatetimeLocalValue(ev.registrationStart) : '';
  $('ev-reg-end').value = ev?.registrationEnd ? toDatetimeLocalValue(ev.registrationEnd) : '';
  $('ev-reg-open').checked = ev ? ev.registrationOpen !== false : true;

  // Published events cannot be reverted to draft via editor
  const isEditingPublished = Boolean(ev && ev.status !== 'draft');
  $('btn-save-draft').classList.toggle('hidden', isEditingPublished);
  $('btn-save-publish').textContent = isEditingPublished ? 'Save Changes' : 'Publish Event';

  $('event-editor-error').classList.add('hidden');
  $('event-editor-card').classList.remove('hidden');
  $('ev-name').focus();
}

function closeEventEditor() {
  state.editingEventId = null;
  $('event-editor-card').classList.add('hidden');
}

async function handleSaveEvent(targetStatus) {
  const errEl = $('event-editor-error');
  errEl.classList.add('hidden');

  const name = $('ev-name').value.trim();
  const venue = $('ev-venue').value.trim();
  const startVal = $('ev-start').value;
  const endVal = $('ev-end').value;
  const regStartVal = $('ev-reg-start').value;
  const regEndVal = $('ev-reg-end').value;
  const capVal = $('ev-capacity').value.trim();

  if (name.length < 2) {
    errEl.textContent = 'Event name must be at least 2 characters.';
    errEl.classList.remove('hidden');
    return;
  }
  if (venue.length < 2) {
    errEl.textContent = 'Venue is required.';
    errEl.classList.remove('hidden');
    return;
  }
  if (!startVal) {
    errEl.textContent = 'Event start date & time is required.';
    errEl.classList.remove('hidden');
    return;
  }
  if (endVal && new Date(endVal) < new Date(startVal)) {
    errEl.textContent = 'Event end time cannot be before start time.';
    errEl.classList.remove('hidden');
    return;
  }
  if (regStartVal && regEndVal && new Date(regEndVal) < new Date(regStartVal)) {
    errEl.textContent = 'Registration close time cannot be before open time.';
    errEl.classList.remove('hidden');
    return;
  }

  const existingEv = state.editingEventId ? findEventById(state.editingEventId) : null;
  const finalStatus = existingEv && existingEv.status !== 'draft' ? existingEv.status : targetStatus;

  const payload = {
    name,
    tagline: $('ev-tagline').value.trim(),
    description: $('ev-description').value.trim(),
    venue,
    status: finalStatus,
    startAt: new Date(startVal),
    endAt: endVal ? new Date(endVal) : null,
    registrationStart: regStartVal ? new Date(regStartVal) : null,
    registrationEnd: regEndVal ? new Date(regEndVal) : null,
    capacity: capVal === '' ? null : Number(capVal),
    registrationOpen: $('ev-reg-open').checked
  };

  $('btn-save-draft').disabled = true;
  $('btn-save-publish').disabled = true;
  try {
    if (state.editingEventId) {
      await updateEvent(state.editingEventId, payload);
      showAlert(`Saved changes to "${name}".`);
    } else {
      const id = await createEvent(payload);
      state.selectedOrganizerEventId = id;
      switchOrgEventsSubtab(finalStatus === 'draft' ? 'draft' : 'published');
      showAlert(`Created "${name}" (${finalStatus}).`);
    }
    closeEventEditor();
  } catch (err) {
    errEl.textContent = err?.message || 'Could not save event.';
    errEl.classList.remove('hidden');
  } finally {
    $('btn-save-draft').disabled = false;
    $('btn-save-publish').disabled = false;
  }
}

function openRestartRegModal(ev) {
  state.restartRegEventId = ev.id;
  $('restart-reg-title').textContent = `Restart Registration — ${ev.name}`;
  const defaultTarget = new Date(Date.now() + 24 * 3600 * 1000);
  const endAt = toJsDate(ev.endAt);
  const initial = endAt && endAt < defaultTarget ? endAt : defaultTarget;
  $('restart-reg-end-input').value = toDatetimeLocalValue(initial);
  $('restart-reg-error').classList.add('hidden');
  $('restart-reg-card').classList.remove('hidden');
}

function closeRestartRegModal() {
  state.restartRegEventId = null;
  $('restart-reg-card').classList.add('hidden');
}

async function handleConfirmRestartReg() {
  const ev = findEventById(state.restartRegEventId);
  if (!ev) return;
  const errEl = $('restart-reg-error');
  errEl.classList.add('hidden');

  const val = $('restart-reg-end-input').value;
  if (!val) {
    errEl.textContent = 'Please select a closing date and time.';
    errEl.classList.remove('hidden');
    return;
  }
  const newEnd = new Date(val);
  if (newEnd.getTime() <= Date.now()) {
    errEl.textContent = 'New registration closing time must be in the future.';
    errEl.classList.remove('hidden');
    return;
  }
  const evEnd = toJsDate(ev.endAt);
  if (evEnd && newEnd.getTime() > evEnd.getTime()) {
    errEl.textContent = 'Registration closing time cannot extend past the event end time.';
    errEl.classList.remove('hidden');
    return;
  }

  const updates = {
    registrationOpen: true,
    registrationEnd: newEnd
  };
  const regStart = toJsDate(ev.registrationStart);
  if (regStart && regStart.getTime() > Date.now()) {
    updates.registrationStart = new Date();
  }

  $('btn-confirm-restart-reg').disabled = true;
  try {
    await updateEvent(ev.id, updates);
    closeRestartRegModal();
    showAlert(`Registrations reopened for "${ev.name}" until ${formatEventDate(newEnd)}.`);
  } catch (err) {
    errEl.textContent = err?.message || 'Could not reopen registrations.';
    errEl.classList.remove('hidden');
  } finally {
    $('btn-confirm-restart-reg').disabled = false;
  }
}

function renderOrganizerEventsList() {
  const drafts = state.allEvents.filter((e) => e.status === 'draft');
  const published = state.allEvents.filter((e) => e.status !== 'draft');

  $('org-drafts-count').textContent = String(drafts.length);
  $('org-published-count').textContent = String(published.length);

  const list = state.orgEventsSubtab === 'draft' ? drafts : published;
  const container = $('org-events-list');
  container.innerHTML = '';

  if (list.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.textContent = state.orgEventsSubtab === 'draft'
      ? 'No draft events. Click "+ Create Event" to start drafting.'
      : 'No published events yet. Publish a draft or create an event.';
    container.appendChild(empty);
    return;
  }

  for (const ev of list) {
    const derived = deriveEventState(ev, Date.now());
    const badge = formatStatusLabel(derived);

    const card = document.createElement('div');
    card.className = 'org-event-card';

    const info = document.createElement('div');
    info.style.flex = '1';
    info.style.minWidth = '220px';

    const badges = document.createElement('div');
    badges.style.display = 'flex';
    badges.style.gap = '6px';
    badges.style.flexWrap = 'wrap';
    badges.style.marginBottom = '6px';

    const b1 = document.createElement('span');
    b1.className = `status-ribbon ${badge.cls}`;
    b1.textContent = ev.status === 'draft' ? 'DRAFT' : badge.text;
    badges.appendChild(b1);

    if (ev.status === 'published' && derived.lifecycle !== 'completed') {
      const b2 = document.createElement('span');
      b2.className = `status-ribbon ${derived.canRegister ? 'status-registered' : 'status-closed'}`;
      b2.textContent = formatRegBadgeText(derived);
      badges.appendChild(b2);
    }

    const title = document.createElement('strong');
    title.style.fontSize = '1.05rem';
    title.textContent = ev.name;

    const meta = document.createElement('p');
    meta.className = 'muted-text';
    meta.style.margin = '4px 0 0';
    meta.style.fontSize = '0.84rem';
    meta.textContent = [
      formatEventDateRange(ev.startAt, ev.endAt),
      ev.venue,
      `${derived.registeredCount}${derived.capacity ? ` / ${derived.capacity}` : ''} reg`
    ].filter(Boolean).join(' · ');

    info.append(badges, title, meta);

    const actions = document.createElement('div');
    actions.className = 'org-event-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'ghost-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openEventEditor(ev));
    actions.appendChild(editBtn);

    if (ev.status === 'draft') {
      const pubBtn = document.createElement('button');
      pubBtn.type = 'button';
      pubBtn.className = 'pill-btn';
      const pubKey = `pub:${ev.id}`;
      pubBtn.textContent = state.confirmActionKey === pubKey ? 'Confirm Publish' : 'Publish';
      pubBtn.addEventListener('click', () =>
        confirmAndRun(pubKey, () => updateEvent(ev.id, { status: 'published' }))
      );

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ghost-btn danger-ghost';
      const delKey = `del:${ev.id}`;
      delBtn.textContent = state.confirmActionKey === delKey ? 'Confirm Delete' : 'Delete';
      delBtn.addEventListener('click', () =>
        confirmAndRun(delKey, () => deleteDraftEvent(ev.id))
      );

      actions.append(pubBtn, delBtn);
    } else {
      if (ev.status === 'published' && derived.lifecycle !== 'completed') {
        if (derived.registrationState === 'closed') {
          const restartBtn = document.createElement('button');
          restartBtn.type = 'button';
          restartBtn.className = 'pill-btn';
          restartBtn.textContent = 'Restart Reg';
          restartBtn.addEventListener('click', () => openRestartRegModal(ev));
          actions.appendChild(restartBtn);
        } else {
          const closeBtn = document.createElement('button');
          closeBtn.type = 'button';
          closeBtn.className = 'ghost-btn';
          const closeKey = `closereg:${ev.id}`;
          closeBtn.textContent = state.confirmActionKey === closeKey ? 'Confirm Close' : 'Close Reg';
          closeBtn.addEventListener('click', () =>
            confirmAndRun(closeKey, () => updateEvent(ev.id, { registrationOpen: false }))
          );
          actions.appendChild(closeBtn);
        }
      }

      if (ev.status === 'published') {
        const archBtn = document.createElement('button');
        archBtn.type = 'button';
        archBtn.className = 'ghost-btn';
        const archKey = `arch:${ev.id}`;
        archBtn.textContent = state.confirmActionKey === archKey ? 'Confirm Archive' : 'Archive';
        archBtn.addEventListener('click', () =>
          confirmAndRun(archKey, () => updateEvent(ev.id, { status: 'archived', registrationOpen: false }))
        );
        actions.appendChild(archBtn);
      }

      const scanBtn = document.createElement('button');
      scanBtn.type = 'button';
      scanBtn.className = 'pill-btn';
      scanBtn.textContent = 'Scan';
      scanBtn.addEventListener('click', () => {
        state.selectedOrganizerEventId = ev.id;
        activateOrganizerTab('scanner');
      });

      const catBtn = document.createElement('button');
      catBtn.type = 'button';
      catBtn.className = 'ghost-btn';
      catBtn.textContent = 'Catalogue';
      catBtn.addEventListener('click', () => {
        state.selectedOrganizerEventId = ev.id;
        activateOrganizerTab('search');
      });

      const monBtn = document.createElement('button');
      monBtn.type = 'button';
      monBtn.className = 'ghost-btn';
      monBtn.textContent = 'Monitor';
      monBtn.addEventListener('click', () => {
        state.selectedOrganizerEventId = ev.id;
        activateOrganizerTab('dashboard');
      });

      actions.append(scanBtn, catBtn, monBtn);
    }

    card.append(info, actions);
    container.appendChild(card);
  }
}

async function confirmAndRun(key, fn) {
  if (state.confirmActionKey !== key) {
    state.confirmActionKey = key;
    clearTimeout(state.confirmActionTimer);
    state.confirmActionTimer = setTimeout(() => {
      state.confirmActionKey = null;
      renderOrganizerEventsList();
    }, 3500);
    renderOrganizerEventsList();
    return;
  }
  state.confirmActionKey = null;
  clearTimeout(state.confirmActionTimer);
  try {
    await fn();
  } catch (err) {
    showAlert(err?.message || 'Action failed.');
  }
}

// --- Scanner (EVT2 Event-Scoped with Cross-Event Rejection) ---
async function startScanner() {
  const targetEventId = state.selectedOrganizerEventId;
  const targetEvent = findEventById(targetEventId);
  $('scanner-reticle-hint').textContent = targetEvent
    ? `Scanning for: ${targetEvent.name}`
    : 'Select an event above before scanning';

  if (!targetEventId || targetEventId === '__all__') {
    showScannerFallback('No event selected', 'Create or select an event from the dropdown above to start scanning.');
    return;
  }

  if (state.cameraStream) return;
  $('scanner-fallback').classList.add('hidden');
  state.scannerPaused = false;
  updateScannerPauseBtnUi();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showScannerFallback('Camera not supported', 'Use the Student Catalogue tab to check attendees in manually.');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 }
      },
      audio: false
    });
    state.cameraStream = stream;
    const video = $('scanner-video');
    video.srcObject = stream;
    await video.play();

    const track = stream.getVideoTracks()[0];
    const caps = typeof track?.getCapabilities === 'function' ? track.getCapabilities() : {};
    state.torchEnabled = false;
    $('btn-torch').classList.toggle('hidden', !caps.torch);
    $('btn-torch').setAttribute('aria-pressed', 'false');

    if ('BarcodeDetector' in window && !state.barcodeDetector) {
      try {
        state.barcodeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
      } catch {
        state.barcodeDetector = null;
      }
    }

    scheduleScanFrame();
  } catch (err) {
    const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
    showScannerFallback(
      denied ? 'Camera permission denied' : 'Camera unavailable',
      denied
        ? 'Allow camera access in your browser site settings, or switch to Student Catalogue for manual check-in.'
        : 'No camera stream could be opened on this device. Switch to Student Catalogue to check students in manually.'
    );
  }
}

function stopScanner() {
  if (state.scannerRaf) {
    cancelAnimationFrame(state.scannerRaf);
    state.scannerRaf = null;
  }
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  const video = $('scanner-video');
  video.srcObject = null;
  state.torchEnabled = false;
  $('btn-torch').classList.add('hidden');
}

function updateScannerPauseBtnUi() {
  const pauseIcon = $('icon-pause');
  const playIcon = $('icon-play');
  const label = $('pause-btn-label');
  if (pauseIcon && playIcon && label) {
    pauseIcon.classList.toggle('hidden', state.scannerPaused);
    playIcon.classList.toggle('hidden', !state.scannerPaused);
    label.textContent = state.scannerPaused ? 'Resume' : 'Pause';
  }
}

function showScannerFallback(title, msg) {
  $('scanner-fallback-title').textContent = title;
  $('scanner-fallback-msg').textContent = msg;
  $('scanner-fallback').classList.remove('hidden');
}

async function toggleTorch() {
  const track = state.cameraStream?.getVideoTracks?.()[0];
  if (!track) return;
  try {
    state.torchEnabled = !state.torchEnabled;
    await track.applyConstraints({ advanced: [{ torch: state.torchEnabled }] });
    $('btn-torch').setAttribute('aria-pressed', String(state.torchEnabled));
  } catch {
    state.torchEnabled = false;
  }
}

function scheduleScanFrame() {
  state.scannerRaf = requestAnimationFrame(scanFrameLoop);
}

async function scanFrameLoop(ts) {
  if (!state.cameraStream) return;
  if (!state.scannerPaused && !state.scannerBusy && ts - state.lastScanFrameAt >= 90) {
    state.lastScanFrameAt = ts;
    const video = $('scanner-video');
    if (video.readyState >= 2 && video.videoWidth > 0) {
      try {
        const rawValue = await decodeVideoQr(video);
        if (rawValue) {
          await handleScannedQrPayload(rawValue);
        }
      } catch {
        // Ignore transient decode errors
      }
    }
  }
  scheduleScanFrame();
}

async function decodeVideoQr(video) {
  if (state.barcodeDetector) {
    try {
      const codes = await state.barcodeDetector.detect(video);
      if (codes && codes.length > 0 && codes[0].rawValue) {
        return codes[0].rawValue;
      }
    } catch {
      state.barcodeDetector = null;
    }
  }

  if (typeof window.jsQR !== 'function') return null;
  const canvas = $('scanner-canvas');
  const maxW = 640;
  const scale = Math.min(1, maxW / video.videoWidth);
  const w = Math.floor(video.videoWidth * scale);
  const h = Math.floor(video.videoHeight * scale);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);
  const imgData = ctx.getImageData(0, 0, w, h);
  const res = window.jsQR(imgData.data, w, h, { inversionAttempts: 'dontInvert' });
  return res?.data || null;
}

async function handleScannedQrPayload(raw) {
  state.scannerBusy = true;
  try {
    const targetEventId = state.selectedOrganizerEventId;
    const targetEvent = findEventById(targetEventId);
    if (!targetEventId || targetEventId === '__all__') {
      await showScanFlash('amber', 'NO EVENT', 'Select an event first', '', 'Choose an event before scanning.');
      return;
    }

    const parsed = parseEventQrPayload(raw);
    if (!parsed) {
      await showScanFlash('red', 'INVALID QR', 'Not an event pass', '', 'Expected GDGC EVT2 rotating pass QR.');
      return;
    }

    if (!isQrAuthorizedForEvent(parsed, targetEventId)) {
      await showScanFlash(
        'red',
        'WRONG EVENT',
        'Event mismatch',
        parsed.eventId,
        `This pass belongs to "${parsed.eventId}", not "${targetEvent?.name || targetEventId}".`
      );
      return;
    }

    let reg = state.eventRegistrations.find((r) => r.uid === parsed.uid);
    if (!reg) {
      reg = await fetchEventRegistrationByUid(targetEventId, parsed.uid);
    }

    if (!reg) {
      await showScanFlash('amber', 'NOT REGISTERED', 'Unknown pass', parsed.uid.slice(0, 10), 'No registration found for this event.');
      return;
    }

    const totp = await verifyTotpToken(
      reg.passSeed,
      parsed.token,
      Math.floor(Date.now() / 1000),
      APP_CONFIG.qrRotationSeconds
    );

    if (!totp.valid) {
      await showScanFlash(
        'red',
        'EXPIRED QR',
        reg.name,
        `${reg.rollNumber} · ${reg.branch}`,
        'Screenshot or expired code. Ask student to refresh their pass.'
      );
      return;
    }

    const txResult = await checkInEventAttendee(targetEventId, reg.uid, state.user.email);
    if (txResult.outcome === 'checked_in') {
      await showScanFlash(
        'green',
        'CHECKED IN',
        txResult.data.name,
        `${txResult.data.rollNumber} · ${txResult.data.branch}`,
        `Welcome to ${targetEvent?.name || targetEventId}`
      );
    } else if (txResult.outcome === 'already_checked_in') {
      const when = formatTimeHHMM(txResult.data.checkedInAt);
      const who = txResult.data.checkedInBy || 'organizer';
      await showScanFlash(
        'red',
        'ALREADY CHECKED IN',
        txResult.data.name,
        `${txResult.data.rollNumber} · ${txResult.data.branch}`,
        `Checked in at ${when} by ${who}`
      );
    } else {
      await showScanFlash('amber', 'NOT REGISTERED', 'Unknown pass', '', 'Registration no longer exists.');
    }
  } catch (err) {
    await showScanFlash('red', 'SCAN ERROR', 'Could not verify', '', err?.message || 'Check network connection.');
  } finally {
    state.scannerBusy = false;
  }
}

async function showScanFlash(color, badge, name, sub, detail) {
  const overlay = $('scan-feedback');
  overlay.classList.remove('hidden', 'flash-green', 'flash-red', 'flash-amber');
  overlay.classList.add(`flash-${color}`);
  $('scan-badge').textContent = badge;
  $('scan-name').textContent = name;
  $('scan-sub').textContent = sub;
  $('scan-detail').textContent = detail;

  if (color === 'green') {
    playFeedbackSound('success', APP_CONFIG.soundDefaultEnabled);
    vibratePattern([60, 40, 120]);
  } else if (color === 'amber') {
    playFeedbackSound('warn', APP_CONFIG.soundDefaultEnabled);
    vibratePattern([90, 40, 90]);
  } else {
    playFeedbackSound('error', APP_CONFIG.soundDefaultEnabled);
    vibratePattern([140, 60, 140]);
  }

  await new Promise((r) => setTimeout(r, 1500));
  overlay.classList.add('hidden');
}

// --- Student Catalogue (Faceted Filter + Server/Client Pagination + Filtered CSV) ---
function bindCatalogueFilterEvents() {
  const yearsWrap = $('cat-filter-years');
  APP_CONFIG.years.forEach((yr) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'filter-chip';
    btn.dataset.year = yr;
    btn.textContent = `${yr} Year`;
    btn.addEventListener('click', () => {
      toggleArrayItem(state.catalogue.years, yr);
      btn.classList.toggle('active', state.catalogue.years.includes(yr));
      resetCataloguePagination();
      loadCataloguePage(true);
    });
    yearsWrap.appendChild(btn);
  });

  const branchesWrap = $('cat-filter-branches');
  APP_CONFIG.branches.forEach((br) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'filter-chip';
    btn.dataset.branch = br;
    btn.textContent = br;
    btn.addEventListener('click', () => {
      toggleArrayItem(state.catalogue.branches, br);
      btn.classList.toggle('active', state.catalogue.branches.includes(br));
      resetCataloguePagination();
      loadCataloguePage(true);
    });
    branchesWrap.appendChild(btn);
  });

  document.querySelectorAll('#cat-filter-status .filter-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.catalogue.status = btn.dataset.status;
      document.querySelectorAll('#cat-filter-status .filter-chip').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      resetCataloguePagination();
      loadCataloguePage(true);
    });
  });

  $('org-search-input').addEventListener('input', (e) => {
    state.catalogue.search = e.target.value;
    clearTimeout(state.catalogue.searchTimer);
    state.catalogue.searchTimer = setTimeout(() => {
      resetCataloguePagination();
      loadCataloguePage(true);
    }, 220);
  });

  $('btn-cat-reset').addEventListener('click', () => {
    state.catalogue.years = [];
    state.catalogue.branches = [];
    state.catalogue.status = 'all';
    state.catalogue.search = '';
    $('org-search-input').value = '';
    document.querySelectorAll('#cat-filter-years .filter-chip, #cat-filter-branches .filter-chip').forEach((b) => {
      b.classList.remove('active');
    });
    document.querySelectorAll('#cat-filter-status .filter-chip').forEach((b) => {
      b.classList.toggle('active', b.dataset.status === 'all');
    });
    resetCataloguePagination();
    loadCataloguePage(true);
  });

  $('btn-cat-prev').addEventListener('click', () => {
    if (state.catalogue.page > 1) {
      state.catalogue.page -= 1;
      loadCataloguePage(false);
    }
  });

  $('btn-cat-next').addEventListener('click', () => {
    if (state.catalogue.hasNext) {
      state.catalogue.page += 1;
      loadCataloguePage(false);
    }
  });

  $('btn-catalogue-export-csv').addEventListener('click', exportFilteredCatalogueCsv);
}

function toggleArrayItem(arr, val) {
  const idx = arr.indexOf(val);
  if (idx === -1) arr.push(val);
  else arr.splice(idx, 1);
}

function resetCataloguePagination() {
  state.catalogue.page = 1;
  state.catalogue.serverCursors = [null];
}

function getCatalogueFilterSummary() {
  const parts = [];
  if (state.catalogue.years.length > 0) parts.push(`Year: ${state.catalogue.years.join(' or ')}`);
  if (state.catalogue.branches.length > 0) parts.push(`Branch: ${state.catalogue.branches.join(' or ')}`);
  if (state.catalogue.status === 'checked_in') parts.push('Status: Checked In');
  else if (state.catalogue.status === 'registered') parts.push('Status: Not Checked In');
  if (state.catalogue.search.trim()) parts.push(`Search: "${state.catalogue.search.trim()}"`);
  return parts.length > 0 ? parts.join(' · ') : 'All registered students';
}

async function loadCataloguePage(resetCursors = false) {
  const targetEventId = state.selectedOrganizerEventId;
  $('cat-active-summary').textContent = getCatalogueFilterSummary();

  if (!targetEventId || targetEventId === '__all__') {
    state.catalogue.items = [];
    state.catalogue.totalCount = 0;
    state.catalogue.hasNext = false;
    renderCatalogueRows();
    return;
  }

  if (resetCursors) {
    state.catalogue.page = 1;
    state.catalogue.serverCursors = [null];
  }

  const filters = {
    years: state.catalogue.years,
    branches: state.catalogue.branches,
    status: state.catalogue.status,
    search: state.catalogue.search
  };

  try {
    const cursor = state.catalogue.serverCursors[state.catalogue.page - 1] || null;
    const res = await fetchEventCataloguePage(targetEventId, {
      filters,
      pageSize: state.catalogue.pageSize,
      cursor
    });

    if (res.serverHandled) {
      state.catalogue.serverHandled = true;
      state.catalogue.items = res.items;
      state.catalogue.totalCount = res.totalCount;
      state.catalogue.hasNext = res.hasNext;
      if (res.nextCursor) {
        state.catalogue.serverCursors[state.catalogue.page] = res.nextCursor;
      }
      renderCatalogueRows();
      return;
    }
  } catch {
    // Fall back to client-side refinement on active event's registrations if offline/index building
  }

  state.catalogue.serverHandled = false;
  renderCatalogueFromState();
}

function renderCatalogueFromState() {
  const filtered = filterStudentsCatalogue(state.eventRegistrations, {
    years: state.catalogue.years,
    branches: state.catalogue.branches,
    status: state.catalogue.status,
    search: state.catalogue.search
  });
  const paged = paginateItems(filtered, state.catalogue.page, state.catalogue.pageSize);
  state.catalogue.items = paged.items;
  state.catalogue.totalCount = paged.totalCount;
  state.catalogue.hasNext = paged.hasNext;
  state.catalogue.page = paged.page;
  renderCatalogueRows();
}

function renderCatalogueRows() {
  const targetEventId = state.selectedOrganizerEventId;
  const container = $('org-attendee-list');
  container.innerHTML = '';

  if (!targetEventId || targetEventId === '__all__') {
    $('org-search-count').textContent = '0 matching';
    $('cat-pagination').classList.add('hidden');
    const p = document.createElement('p');
    p.className = 'muted-text';
    p.textContent = 'Select a specific event above to browse its student catalogue.';
    container.appendChild(p);
    return;
  }

  const total = state.catalogue.totalCount;
  const items = state.catalogue.items;
  $('org-search-count').textContent = `${total} matching`;

  const totalPages = Math.max(1, Math.ceil(total / state.catalogue.pageSize));
  const pagEl = $('cat-pagination');
  if (total > state.catalogue.pageSize || state.catalogue.page > 1) {
    pagEl.classList.remove('hidden');
    $('btn-cat-prev').disabled = state.catalogue.page <= 1;
    $('btn-cat-next').disabled = !state.catalogue.hasNext;
    $('cat-page-info').textContent = `Page ${state.catalogue.page} of ${totalPages}`;
  } else {
    pagEl.classList.add('hidden');
  }

  if (items.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.textContent = 'No students match the selected filters.';
    container.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const r of items) {
    const row = document.createElement('div');
    row.className = 'attendee-row';

    const main = document.createElement('div');
    main.className = 'attendee-main';

    const title = document.createElement('p');
    title.className = 'attendee-name';
    title.textContent = `${r.name} · ${r.rollNumber}`;

    const meta = document.createElement('p');
    meta.className = 'attendee-meta';
    const statusText = r.status === 'checked_in'
      ? `Checked in at ${formatTimeHHMM(r.checkedInAt)}`
      : 'Not checked in';
    meta.textContent = `${r.branch} (${r.year} Year) · ${r.email} · ${statusText}`;

    main.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 'attendee-actions';

    const btn = document.createElement('button');
    btn.type = 'button';

    if (r.status === 'checked_in') {
      const confirming = state.undoConfirmUid === r.uid;
      btn.className = confirming ? 'primary-btn' : 'ghost-btn';
      btn.textContent = confirming ? 'Confirm Undo' : 'Undo';
      btn.addEventListener('click', () => handleManualUndoClick(targetEventId, r.uid, btn));
    } else {
      btn.className = 'primary-btn';
      btn.textContent = 'Check in';
      btn.addEventListener('click', () => handleManualCheckInClick(targetEventId, r.uid, btn));
    }

    actions.appendChild(btn);
    row.append(main, actions);
    fragment.appendChild(row);
  }
  container.appendChild(fragment);
}

async function handleManualCheckInClick(eventId, uid, btn) {
  btn.disabled = true;
  try {
    const res = await checkInEventAttendee(eventId, uid, state.user.email);
    if (res.outcome === 'checked_in') {
      playFeedbackSound('success', APP_CONFIG.soundDefaultEnabled);
      await loadCataloguePage(false);
    } else if (res.outcome === 'already_checked_in') {
      showAlert(`${res.data.name} was already checked in.`);
    }
  } catch (err) {
    showAlert(`Check-in failed: ${err?.message || 'network error'}`);
  } finally {
    btn.disabled = false;
  }
}

async function handleManualUndoClick(eventId, uid, btn) {
  if (state.undoConfirmUid !== uid) {
    state.undoConfirmUid = uid;
    clearTimeout(state.undoConfirmTimer);
    state.undoConfirmTimer = setTimeout(() => {
      state.undoConfirmUid = null;
      renderCatalogueRows();
    }, 3500);
    renderCatalogueRows();
    return;
  }

  state.undoConfirmUid = null;
  clearTimeout(state.undoConfirmTimer);
  btn.disabled = true;
  try {
    await undoCheckInEventAttendee(eventId, uid, state.user.email);
    await loadCataloguePage(false);
  } catch (err) {
    showAlert(`Undo failed: ${err?.message || 'network error'}`);
  } finally {
    btn.disabled = false;
  }
}

async function exportFilteredCatalogueCsv() {
  const targetEventId = state.selectedOrganizerEventId;
  if (!targetEventId || targetEventId === '__all__') {
    showAlert('Select a specific event to export its filtered student list.');
    return;
  }
  const btn = $('btn-catalogue-export-csv');
  btn.disabled = true;
  try {
    const filters = {
      years: state.catalogue.years,
      branches: state.catalogue.branches,
      status: state.catalogue.status,
      search: state.catalogue.search
    };
    let rows;
    try {
      const serverDocs = await fetchEventCatalogueAllForExport(targetEventId, filters);
      rows = filterStudentsCatalogue(serverDocs, filters);
    } catch {
      rows = filterStudentsCatalogue(state.eventRegistrations, filters);
    }
    const csv = buildRegistrationsCsv(rows);
    triggerCsvDownload(csv, `gdgc-${targetEventId}-filtered-${new Date().toISOString().slice(0, 10)}.csv`);
  } finally {
    btn.disabled = false;
  }
}

function triggerCsvDownload(csv, filename) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// --- Event-Context-Aware Dashboard & CSV ---
function getDashboardRegistrationsContext() {
  const targetId = state.selectedOrganizerEventId;
  if (targetId === '__all__') {
    const combined = Object.values(state.registrationsByEvent).flat();
    const stats = aggregatePlatformStats(state.allEvents, state.registrationsByEvent, Date.now());
    return {
      isAll: true,
      title: 'Platform-Wide Monitoring',
      subtitle: 'Aggregated across events loaded this session (select an event above for live 3h check-in stream).',
      regs: combined,
      total: stats.totalRegistrations,
      checkedIn: stats.totalCheckIns,
      cap: null
    };
  }
  const ev = findEventById(targetId);
  const regs = state.eventRegistrations;
  const cap = typeof ev?.capacity === 'number' && ev.capacity > 0 ? ev.capacity : null;
  return {
    isAll: false,
    title: ev ? `${ev.name} — Live Attendance` : 'Live Attendance',
    subtitle: ev ? `Isolated listener for events/${ev.id}` : 'Select an event above.',
    regs,
    total: regs.length,
    checkedIn: regs.filter((r) => r.status === 'checked_in').length,
    cap
  };
}

function renderDashboard() {
  const ctx = getDashboardRegistrationsContext();
  $('dash-title').textContent = ctx.title;
  $('dash-subtitle').textContent = ctx.subtitle;

  const remaining = Math.max(0, ctx.total - ctx.checkedIn);
  const rate = ctx.total > 0 ? Math.round((ctx.checkedIn / ctx.total) * 100) : 0;

  $('kpi-registered').textContent = ctx.cap ? `${ctx.total} / ${ctx.cap}` : String(ctx.total);
  $('kpi-capacity-badge').classList.toggle('hidden', !(ctx.cap && ctx.total >= ctx.cap));
  $('kpi-checkedin').textContent = String(ctx.checkedIn);
  $('kpi-remaining').textContent = String(remaining);
  $('kpi-rate').textContent = `${rate}%`;

  renderBranchBars(ctx.regs);
  renderArrivalsSparkline(ctx.regs);
  renderRecentCheckIns();
}

function renderBranchBars(regs) {
  const container = $('branch-bars');
  container.innerHTML = '';

  if (regs.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.textContent = 'No registrations recorded yet.';
    container.appendChild(empty);
    return;
  }

  const counts = new Map();
  for (const b of APP_CONFIG.branches) counts.set(b, { total: 0, inCount: 0 });
  for (const r of regs) {
    const entry = counts.get(r.branch) || { total: 0, inCount: 0 };
    entry.total += 1;
    if (r.status === 'checked_in') entry.inCount += 1;
    counts.set(r.branch, entry);
  }

  const maxTotal = Math.max(1, ...Array.from(counts.values(), (v) => v.total));
  for (const [branch, c] of counts.entries()) {
    const row = document.createElement('div');
    row.className = 'bar-row';

    const label = document.createElement('span');
    label.textContent = branch;

    const track = document.createElement('div');
    track.className = 'bar-track';

    const barReg = document.createElement('div');
    barReg.className = 'bar-reg';
    barReg.style.width = `${(c.total / maxTotal) * 100}%`;

    const barIn = document.createElement('div');
    barIn.className = 'bar-in';
    barIn.style.width = `${(c.inCount / maxTotal) * 100}%`;

    track.append(barReg, barIn);

    const nums = document.createElement('span');
    nums.className = 'tabular';
    nums.textContent = `${c.inCount}/${c.total}`;

    row.append(label, track, nums);
    container.appendChild(row);
  }
}

function renderArrivalsSparkline(regs) {
  const wrap = $('arrivals-sparkline');
  const buckets = bucketArrivals(regs, 10);
  if (buckets.length === 0) {
    wrap.innerHTML = '<p class="muted-text">No check-ins yet. Arrival activity appears here as attendees scan in.</p>';
    return;
  }

  const w = 320;
  const h = 100;
  const pad = 12;
  const maxVal = Math.max(1, ...buckets.map((b) => b.count));
  const stepX = buckets.length > 1 ? (w - pad * 2) / (buckets.length - 1) : 0;

  const coords = buckets.map((b, i) => {
    const x = pad + (buckets.length === 1 ? (w - pad * 2) / 2 : i * stepX);
    const y = h - pad - (b.count / maxVal) * (h - pad * 2);
    return { x, y };
  });
  const points = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`);
  const areaPoints = coords.length > 1
    ? `${coords[0].x.toFixed(1)},${h - pad} ${points.join(' ')} ${coords[coords.length - 1].x.toFixed(1)},${h - pad}`
    : '';
  const dots = coords.map((p) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="var(--g-blue)"/>`).join('');

  const firstLabel = buckets[0].label;
  const lastLabel = buckets[buckets.length - 1].label;

  wrap.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Check-in arrivals over time">
      <defs>
        <linearGradient id="sparkAreaGrad" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#4285F4" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="#4285F4" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="var(--border-subtle)" stroke-width="1"/>
      ${areaPoints ? `<polygon fill="url(#sparkAreaGrad)" points="${areaPoints}"/>` : ''}
      ${coords.length > 1 ? `<polyline fill="none" stroke="var(--g-blue)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" points="${points.join(' ')}"/>` : ''}
      ${dots}
    </svg>
    <div class="qr-meta-row" style="justify-content:space-between;">
      <span>${firstLabel}</span>
      <span>Peak: ${maxVal}/10m</span>
      <span>${lastLabel}</span>
    </div>
  `;
}

function renderRecentCheckIns() {
  const list = $('recent-checkins-list');
  list.innerHTML = '';

  const targetId = state.selectedOrganizerEventId;
  const recent = targetId && targetId !== '__all__'
    ? filterRecentCheckInsWindow(state.recentCheckIns, Date.now())
    : filterRecentCheckInsWindow(Object.values(state.registrationsByEvent).flat(), Date.now());

  if (recent.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted-text';
    li.textContent = 'No check-ins in the last 3 hours.';
    list.appendChild(li);
    return;
  }

  for (const r of recent) {
    const li = document.createElement('li');
    li.className = 'recent-item';

    const left = document.createElement('span');
    left.textContent = `${r.name} (${r.rollNumber} · ${r.branch})`;

    const right = document.createElement('span');
    right.className = 'tabular muted-inline';
    right.textContent = formatTimeHHMM(r.checkedInAt);

    li.append(left, right);
    list.appendChild(li);
  }
}

function exportRegistrationsCsv() {
  const ctx = getDashboardRegistrationsContext();
  const csv = buildRegistrationsCsv(ctx.regs);
  const slug = state.selectedOrganizerEventId === '__all__' ? 'all-events' : (state.selectedOrganizerEventId || 'event');
  triggerCsvDownload(csv, `gdgc-${slug}-${new Date().toISOString().slice(0, 10)}.csv`);
}

init();
