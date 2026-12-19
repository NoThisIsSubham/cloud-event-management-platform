/**
 * ============================================================================
 * CAMPUS EVENT PASS — SINGLE CONFIGURATION BLOCK
 * Edit this file to configure Firebase, event defaults, branches, years,
 * QR rotation interval, and allowed email domain.
 * ============================================================================
 */
export const APP_CONFIG = {
  // Paste your Firebase Web App config from Firebase Console -> Project Settings
  firebase: {
    apiKey: 'AIzaSyCjkOUTiCCj12PlDN4GDN5wRr_yHd3uTew',
    authDomain: 'gdgc-cloud-project.firebaseapp.com',
    projectId: 'gdgc-cloud-project',
    storageBucket: 'gdgc-cloud-project.firebasestorage.app',
    messagingSenderId: '346375454494',
    appId: '1:346375454494:web:6cb6feea4f7c841c29d30f'
  },

  // Fallback event metadata used on the Landing page and if config/event is missing
  eventDefaults: {
    name: 'Campus Fest 2027',
    tagline: 'Your pass to the night',
    dateIso: '2027-01-15T17:00:00+05:30',
    venue: 'Main Auditorium',
    registrationOpen: true,
    capacity: null
  },

  // Registration chip options (must stay aligned with firestore.rules)
  branches: ['CSE', 'IT', 'ECE', 'EEE', 'Mechanical', 'Civil', 'Other'],
  years: ['1st', '2nd', '3rd', '4th'],

  // Rotating TOTP QR window in seconds
  qrRotationSeconds: 30,

  // Restrict Google Sign-In to a campus domain (e.g. "college.edu"), or "" for any Google account
  allowedEmailDomain: '',

  // Default audio feedback preference (users can toggle in the top bar)
  soundDefaultEnabled: true
};
