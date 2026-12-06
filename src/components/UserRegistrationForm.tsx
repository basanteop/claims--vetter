import React, { useState } from 'react';
import { UserPlus } from 'lucide-react';
import {
  AuditorRegistrationInput,
  EMAIL_PATTERN,
  MIN_PASSWORD_LENGTH,
  describeFirebaseAuthError,
  registerFirebaseAuditor,
} from '../services/authService';

interface UserRegistrationFormProps {
  onSuccess: (message: string) => void;
  onCancel: () => void;
}

const DEFAULT_FORM: AuditorRegistrationInput = {
  displayName: '',
  email: '',
  password: '',
  role: 'claims_officer',
  department: 'St. John of God Hospital Claims Unit',
};

/**
 * Self-service auditor registration backed by Firebase Email/Password auth.
 * Creates the Auth account, sends the verification email, and parks the
 * chosen role until the rules-guarded Firestore profile can be written.
 */
export default function UserRegistrationForm({ onSuccess, onCancel }: UserRegistrationFormProps) {
  const [form, setForm] = useState<AuditorRegistrationInput>(DEFAULT_FORM);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const update = <K extends keyof AuditorRegistrationInput>(key: K, value: AuditorRegistrationInput[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await registerFirebaseAuditor(form);
      onSuccess(
        `Account created for ${form.email.trim()}. A verification email was sent — open the link, then refresh the page to activate your ${form.role === 'viewer' ? 'Viewer' : 'Claims Officer'} profile.`
      );
    } catch (err) {
      setError(describeFirebaseAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3.5">
      {error && (
        <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 font-medium">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Full Name & Title</label>
          <input
            type="text"
            required
            placeholder="e.g. Dr. Kofi Owusu"
            value={form.displayName}
            onChange={(e) => update('displayName', e.target.value)}
            className="w-full border border-slate-300 rounded-lg px-3 py-2"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Facility Email</label>
          <input
            type="email"
            required
            autoComplete="username"
            placeholder="e.g. k.owusu@stjohn-nhis.org"
            value={form.email}
            onChange={(e) => update('email', e.target.value.toLowerCase())}
            className="w-full border border-slate-300 rounded-lg px-3 py-2 font-mono"
          />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Password</label>
          <input
            type="password"
            required
            autoComplete="new-password"
            placeholder={`Min. ${MIN_PASSWORD_LENGTH} characters`}
            value={form.password}
            onChange={(e) => update('password', e.target.value)}
            className="w-full border border-slate-300 rounded-lg px-3 py-2 font-mono"
          />
        </div>
        <div>
          <label className="block font-semibold text-slate-700 mb-1">Assigned RBAC Role</label>
          <select
            value={form.role}
            onChange={(e) => update('role', e.target.value as AuditorRegistrationInput['role'])}
            className="w-full border border-slate-300 rounded-lg px-3 py-2 bg-white"
          >
            {/* Self-service registration is limited to non-privileged roles;
                admin / senior_auditor accounts must be provisioned out-of-band. */}
            <option value="claims_officer">Hospital Claims Officer (Masked PHI)</option>
            <option value="viewer">Compliance Viewer (Read-Only Masked)</option>
          </select>
        </div>
      </div>

      <div>
        <label className="block font-semibold text-slate-700 mb-1">Hospital Unit / Department</label>
        <input
          type="text"
          required
          value={form.department}
          onChange={(e) => update('department', e.target.value)}
          className="w-full border border-slate-300 rounded-lg px-3 py-2"
        />
      </div>

      <p className="text-[11px] text-slate-500 leading-relaxed">
        Accounts are secured by Firebase Email &amp; Password authentication. After registering you must open the
        verification email before your role profile activates. Admin and Senior Auditor roles are provisioned by an
        administrator.
      </p>

      <div className="flex justify-end gap-2 pt-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy}
          className="px-5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors flex items-center gap-1.5 disabled:opacity-60"
        >
          <UserPlus className="w-3.5 h-3.5" />
          {busy ? 'Creating Account…' : 'Create Account'}
        </button>
      </div>
    </form>
  );
}
