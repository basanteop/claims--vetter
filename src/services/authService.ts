// Firebase Authentication helpers for the NHIS auditor login.
// Replaces the legacy plaintext localStorage account system: credentials are
// now verified by Firebase Email/Password auth, and RBAC roles come from the
// rules-guarded /users/{uid} Firestore profile.

import { createUserWithEmailAndPassword, sendEmailVerification, updateProfile } from 'firebase/auth';
import { auth } from '../firebase';
import { UserRole } from '../types/nhis';

export const MIN_PASSWORD_LENGTH = 6;
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isSelfServiceRole(role: string): role is UserRole {
  return role === 'claims_officer' || role === 'viewer';
}

const pendingRoleKey = (uid: string): string => `nhis_pending_role_${uid}`;

/**
 * Self-service registration can only pick claims_officer/viewer, but Firestore
 * rules block profile creation until the email is verified. The chosen role is
 * parked here so the App auth listener can apply it when the profile is first
 * written after verification.
 */
export function rememberPendingRole(uid: string, role: UserRole): void {
  try {
    sessionStorage.setItem(pendingRoleKey(uid), role);
  } catch {
    // sessionStorage unavailable — role falls back to claims_officer.
  }
}

export function peekPendingRole(uid: string): UserRole | null {
  try {
    const role = sessionStorage.getItem(pendingRoleKey(uid));
    return role && isSelfServiceRole(role) ? role : null;
  } catch {
    return null;
  }
}

export function clearPendingRole(uid: string): void {
  try {
    sessionStorage.removeItem(pendingRoleKey(uid));
  } catch {
    // ignore
  }
}

/** Maps Firebase Auth error codes to actionable operator-friendly messages. */
export function describeFirebaseAuthError(error: unknown): string {
  const code = (error as { code?: string })?.code || '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Incorrect email or password.';
    case 'auth/invalid-email':
      return 'That email address format is not valid.';
    case 'auth/missing-password':
      return 'Enter your password.';
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Sign in instead.';
    case 'auth/weak-password':
      return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is not enabled for this Firebase project. Enable it in Firebase Console → Authentication → Sign-in method.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a minute and try again.';
    case 'auth/network-request-failed':
      return 'Network error. Check your connection and retry.';
    case 'auth/invalid-action-code':
    case 'auth/expired-action-code':
      return 'This link is invalid or expired. Request a new one.';
    case 'auth/requires-recent-login':
      return 'For security, please sign in again before retrying.';
    case 'auth/user-disabled':
      return 'This account has been disabled. Contact an administrator.';
    default:
      return error instanceof Error && error.message ? error.message : 'Authentication failed. Please try again.';
  }
}

export interface AuditorRegistrationInput {
  email: string;
  password: string;
  displayName: string;
  role: UserRole;
  department: string;
}

export function validateAuditorRegistration(input: AuditorRegistrationInput): string | null {
  if (!EMAIL_PATTERN.test(input.email.trim())) return 'Enter a valid facility email address.';
  if (input.password.length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (input.displayName.trim().length < 2) return 'Enter your full name.';
  if (input.department.trim().length < 2) return 'Enter your hospital unit / department.';
  if (!isSelfServiceRole(input.role)) return 'Self-service registration is limited to Claims Officer or Viewer roles.';
  return null;
}

/**
 * Creates a Firebase Auth account, sets the display name, sends the
 * verification email, and parks the chosen self-service role until the
 * rules-guarded /users/{uid} profile can be created (after verification).
 */
export async function registerFirebaseAuditor(input: AuditorRegistrationInput): Promise<void> {
  const validationError = validateAuditorRegistration(input);
  if (validationError) throw new Error(validationError);

  const credential = await createUserWithEmailAndPassword(auth, input.email.trim(), input.password);
  await updateProfile(credential.user, { displayName: input.displayName.trim() });
  await sendEmailVerification(credential.user);
  rememberPendingRole(credential.user.uid, input.role);
}
