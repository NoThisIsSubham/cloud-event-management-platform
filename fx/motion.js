/**
 * Fluid Google-inspired motion & theme enhancements (GSAP 3 + graceful fallback).
 * Purely visual — never mutates application state or Firebase logic.
 */

const THEME_STORAGE_KEY = 'gdgc_pass_theme';

function prefersReducedMotion() {
  return typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function hasGsap() {
  return typeof window !== 'undefined' && typeof window.gsap !== 'undefined';
}

export function initThemeToggle() {
  const root = document.documentElement;
  const btn = document.getElementById('btn-theme-toggle');

  const getSystemTheme = () =>
    window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

  const applyTheme = (theme) => {
    root.setAttribute('data-theme', theme);
    const sun = document.getElementById('icon-theme-sun');
    const moon = document.getElementById('icon-theme-moon');
    if (sun && moon) {
      sun.classList.toggle('hidden', theme !== 'dark');
      moon.classList.toggle('hidden', theme === 'dark');
    }
    if (btn) {
      btn.setAttribute(
        'aria-label',
        theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'
      );
    }
  };

  let saved = null;
  try {
    saved = localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    saved = null;
  }

  applyTheme(saved === 'dark' || saved === 'light' ? saved : getSystemTheme());

  if (btn) {
    btn.addEventListener('click', () => {
      const current = root.getAttribute('data-theme') || getSystemTheme();
      const next = current === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
      if (hasGsap() && !prefersReducedMotion()) {
        window.gsap.fromTo(
          btn,
          { rotate: -25, scale: 0.9 },
          { rotate: 0, scale: 1, duration: 0.35, ease: 'back.out(2)' }
        );
      }
    });
  }
}

const GLOW_SURFACE_SELECTOR =
  '.ticket-card, .reg-card, .dash-card, .kpi-card, .attendee-row, .center-card, .event-card, .detail-card, .pass-item-card, .org-event-card';

function initEdgeGlowTracking() {
  if (prefersReducedMotion()) return;
  const handleMove = (e) => {
    if (e.pointerType === 'touch') return;
    const target = e.target instanceof Element ? e.target : document.elementFromPoint(e.clientX, e.clientY);
    const card = target?.closest?.(GLOW_SURFACE_SELECTOR);
    if (!card) return;
    const rect = card.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * 100;
    const my = ((e.clientY - rect.top) / rect.height) * 100;
    card.style.setProperty('--mx', `${mx.toFixed(1)}%`);
    card.style.setProperty('--my', `${my.toFixed(1)}%`);
  };
  document.addEventListener('pointermove', handleMove, { passive: true });
  document.addEventListener('mousemove', handleMove, { passive: true });
}

function initCursorSplurge(gsap) {
  const layer = document.getElementById('cursor-splurge-layer');
  if (!layer) return;

  const blobs = [
    { el: layer.querySelector('.splurge-1'), dur: 0.28 },
    { el: layer.querySelector('.splurge-2'), dur: 0.52 },
    { el: layer.querySelector('.splurge-3'), dur: 0.82 }
  ].filter((b) => b.el);

  if (blobs.length === 0) return;

  const movers = blobs.map((b) => ({
    xTo: gsap.quickTo(b.el, 'x', { duration: b.dur, ease: 'power3.out' }),
    yTo: gsap.quickTo(b.el, 'y', { duration: b.dur, ease: 'power3.out' })
  }));

  let active = false;
  const handlePointer = (e) => {
    if (e.pointerType === 'touch') return;
    if (!active) {
      active = true;
      layer.classList.add('is-active');
    }
    for (const m of movers) {
      m.xTo(e.clientX);
      m.yTo(e.clientY);
    }
  };

  window.addEventListener('pointermove', handlePointer, { passive: true });
  window.addEventListener('mousemove', handlePointer, { passive: true });

  document.addEventListener('pointerleave', () => {
    active = false;
    layer.classList.remove('is-active');
  });
}

export function initMotion() {
  initThemeToggle();
  initEdgeGlowTracking();
  if (prefersReducedMotion() || !hasGsap()) return;

  const gsap = window.gsap;
  initCursorSplurge(gsap);

  // Fluid ambient Google 4-color aura orbs
  const orbs = document.querySelectorAll('.aura-orb');
  orbs.forEach((orb, idx) => {
    const xRange = idx % 2 === 0 ? 64 : -58;
    const yRange = idx < 2 ? 48 : -52;
    gsap.to(orb, {
      x: xRange,
      y: yRange,
      scale: 1.12 + idx * 0.04,
      duration: 8 + idx * 2,
      repeat: -1,
      yoyo: true,
      ease: 'sine.inOut'
    });
  });

  // Gentle breathing pulse on landing ticket halo
  const previewHalo = document.querySelector('.preview-ambient-halo');
  if (previewHalo) {
    gsap.to(previewHalo, {
      rotation: 24,
      scale: 1.07,
      duration: 7,
      repeat: -1,
      yoyo: true,
      ease: 'sine.inOut'
    });
  }

  // Subtle floating preview ticket on landing
  const floatTicket = document.querySelector('.ticket-preview-float');
  if (floatTicket) {
    gsap.to(floatTicket, {
      y: -10,
      rotation: 1.2,
      duration: 3.2,
      repeat: -1,
      yoyo: true,
      ease: 'sine.inOut'
    });
  }

  // Interactive 3D perspective tilt on student pass card
  const passCard = document.getElementById('pass-card');
  if (passCard) {
    const rotXTo = gsap.quickTo(passCard, 'rotationX', { duration: 0.35, ease: 'power3.out' });
    const rotYTo = gsap.quickTo(passCard, 'rotationY', { duration: 0.35, ease: 'power3.out' });

    passCard.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      const rect = passCard.getBoundingClientRect();
      const nx = (e.clientX - rect.left) / rect.width - 0.5;
      const ny = (e.clientY - rect.top) / rect.height - 0.5;
      rotYTo(nx * 8);
      rotXTo(-ny * 8);
    });

    passCard.addEventListener('pointerleave', () => {
      rotXTo(0);
      rotYTo(0);
    });
  }

  // Google Lens-inspired scanner laser sweep
  const laser = document.querySelector('.reticle-laser');
  if (laser) {
    gsap.fromTo(
      laser,
      { y: 12, opacity: 0.35 },
      {
        y: 204,
        opacity: 0.95,
        duration: 1.8,
        repeat: -1,
        yoyo: true,
        ease: 'sine.inOut'
      }
    );
  }
}

export function animateViewEnter(viewName) {
  if (prefersReducedMotion() || !hasGsap()) return;
  const gsap = window.gsap;
  const view = document.getElementById(`view-${viewName}`);
  if (!view) return;

  if (viewName === 'discover' || viewName === 'landing') {
    const targets = view.querySelectorAll('.eyebrow, .hero-title, .hero-meta, .countdown-row, .cta-stack, .landing-preview');
    gsap.fromTo(
      targets,
      { opacity: 0, y: 18 },
      { opacity: 1, y: 0, duration: 0.55, stagger: 0.05, ease: 'power3.out', clearProps: 'transform,opacity' }
    );
  } else if (viewName === 'explore' || viewName === 'passes') {
    const cards = view.querySelectorAll('.event-card, .pass-item-card, .center-card');
    if (cards.length > 0) {
      gsap.fromTo(
        cards,
        { opacity: 0, y: 14 },
        { opacity: 1, y: 0, duration: 0.4, stagger: 0.04, ease: 'power3.out', clearProps: 'transform,opacity' }
      );
    }
  } else if (viewName === 'event-detail' || viewName === 'account') {
    gsap.fromTo(
      view,
      { opacity: 0, y: 12 },
      { opacity: 1, y: 0, duration: 0.38, ease: 'power3.out', clearProps: 'transform,opacity' }
    );
  } else if (viewName === 'pass') {
    const card = document.getElementById('pass-card');
    const actions = view.querySelector('.pass-actions');
    if (card) {
      gsap.fromTo(
        card,
        { opacity: 0, y: 22, scale: 0.97 },
        { opacity: 1, y: 0, scale: 1, duration: 0.55, ease: 'power3.out', clearProps: 'opacity,scale' }
      );
    }
    if (actions) {
      gsap.fromTo(
        actions,
        { opacity: 0, y: 14 },
        { opacity: 1, y: 0, duration: 0.45, delay: 0.14, ease: 'power2.out', clearProps: 'transform,opacity' }
      );
    }
  } else if (viewName === 'register') {
    const parts = view.querySelectorAll('.reg-card, .mini-ticket-wrap');
    gsap.fromTo(
      parts,
      { opacity: 0, y: 16 },
      { opacity: 1, y: 0, duration: 0.45, stagger: 0.08, ease: 'power3.out', clearProps: 'transform,opacity' }
    );
  } else if (viewName === 'organizer') {
    gsap.fromTo(
      view,
      { opacity: 0, y: 10 },
      { opacity: 1, y: 0, duration: 0.35, ease: 'power2.out', clearProps: 'transform,opacity' }
    );
  }
}

export function animateRegStep(stepIndex) {
  if (prefersReducedMotion() || !hasGsap()) return;
  const activeStep = document.querySelector(`.reg-step[data-step="${stepIndex}"]`);
  if (!activeStep) return;
  window.gsap.fromTo(
    activeStep,
    { opacity: 0, x: 14 },
    { opacity: 1, x: 0, duration: 0.28, ease: 'power2.out', clearProps: 'transform,opacity' }
  );
}

export function animateTabEnter(tabName) {
  if (prefersReducedMotion() || !hasGsap()) return;
  const panel = document.getElementById(`org-panel-${tabName}`);
  if (!panel) return;
  if (tabName === 'dashboard') {
    const cards = panel.querySelectorAll('.kpi-card, .dash-card');
    window.gsap.fromTo(
      cards,
      { opacity: 0, y: 14 },
      { opacity: 1, y: 0, duration: 0.4, stagger: 0.05, ease: 'power3.out', clearProps: 'transform,opacity' }
    );
  } else {
    window.gsap.fromTo(
      panel,
      { opacity: 0, y: 10 },
      { opacity: 1, y: 0, duration: 0.28, ease: 'power2.out', clearProps: 'transform,opacity' }
    );
  }
}

export function pulseQrRotation() {
  if (prefersReducedMotion() || !hasGsap()) return;
  const target = document.getElementById('qr-code-target');
  if (!target) return;
  window.gsap.fromTo(
    target,
    { scale: 0.92, opacity: 0.55 },
    { scale: 1, opacity: 1, duration: 0.38, ease: 'back.out(1.8)', clearProps: 'transform,opacity' }
  );
}
