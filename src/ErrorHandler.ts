import { FirebaseError } from 'firebase/app';

const AUTH_ERROR_MESSAGES: { [key: string]: string } = {
  'auth/user-not-found': 'Invalid email or password.',
  'auth/wrong-password': 'Invalid email or password.',
  'auth/invalid-credential': 'Invalid email or password.',
  'auth/email-already-in-use': 'This email is already registered. Please sign in.',
  'auth/invalid-email': 'Please enter a valid email address.',
  'auth/weak-password': 'Password must be at least 6 characters long.',
  'auth/too-many-requests': 'Too many attempts. Please wait a moment and try again.',
  'auth/operation-not-allowed': 'Email/password registration is currently disabled.',
  'auth/network-request-failed': 'Network error. Please check your internet connection.',
  'auth/popup-closed-by-user': 'Google Sign-In was cancelled. Please try again.',
  'auth/cancelled-popup-request': 'Google Sign-In was cancelled. Please try again.',
  'permission-denied': 'Permission denied while saving profile data. Please verify your registration details and try again.',
  'unauthenticated': 'Your session expired. Please sign in again.',
  'unavailable': 'Service temporarily unavailable. Please check your internet connection and try again.',
  'invalid-argument': 'Invalid registration details provided. Please check your entries and try again.',
};

export const getAuthErrorMessage = (error: any): string => {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (import.meta.env?.MODE !== 'test') {
    console.error('[NexCivic ErrorHandler]', code || 'unknown-error', error);
  }
  if (error instanceof FirebaseError || code.startsWith('auth/') || Boolean(AUTH_ERROR_MESSAGES[code])) {
    return AUTH_ERROR_MESSAGES[code] || 'An unexpected authentication error occurred. Please try again.';
  }
  return 'An unexpected error occurred. Please try again.';
};
