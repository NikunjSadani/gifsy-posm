'use client';

/**
 * A labelled password input with a Show/Hide toggle — the same look and behaviour as the login page's
 * password box (rounded-xl, brand focus ring, a "Show"/"Hide" button).
 *
 * Accessibility: the toggle is a real toggle button — a constant, per-field accessible name ("Show new
 * password", from the label) plus
 * `aria-pressed` (true while the password is visible), so a screen reader announces "pressed / not
 * pressed" instead of a name that flips. `invalid` + `errorId` mark the field `aria-invalid` and link it
 * to the form's error line via `aria-describedby` (with the hint, when there is one).
 */

import { useState } from 'react';

export function PasswordField({
  id,
  label,
  value,
  onChange,
  autoComplete,
  placeholder,
  autoFocus,
  hint,
  className,
  invalid,
  errorId,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: 'current-password' | 'new-password';
  placeholder?: string;
  autoFocus?: boolean;
  hint?: string;
  className?: string;
  /** This field is (part of) the reason for the current error. */
  invalid?: boolean;
  /** The id of the error element to describe this field with while `invalid`. */
  errorId?: string;
}) {
  const [show, setShow] = useState(false);
  const hintId = hint ? `${id}-hint` : undefined;
  const describedBy = [hintId, invalid && errorId ? errorId : undefined].filter(Boolean).join(' ') || undefined;
  return (
    <div className={className}>
      <label htmlFor={id} className="block text-sm font-medium text-gray-700 mb-2">
        {label}
      </label>
      <div className="flex items-stretch rounded-xl border-2 border-gray-200 focus-within:border-[var(--brand-primary)] transition-colors overflow-hidden">
        <input
          id={id}
          type={show ? 'text' : 'password'}
          autoComplete={autoComplete}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoFocus={autoFocus}
          aria-describedby={describedBy}
          aria-invalid={invalid ? true : undefined}
          className="flex-1 min-w-0 px-4 py-3 text-base text-gray-900 focus:outline-none"
        />
        <button
          type="button"
          onClick={() => setShow((s) => !s)}
          className="min-w-11 px-3 text-sm font-medium text-gray-500 hover:text-gray-700 bg-gray-50 border-l border-gray-200"
          // A distinct name per field ("Show new password") so a screen-reader user knows which field it
          // reveals; constant (never flips to "Hide") + pressed state = the toggle-button pattern.
          aria-label={`Show ${label.charAt(0).toLowerCase()}${label.slice(1)}`}
          aria-pressed={show}
          aria-controls={id}
        >
          <span aria-hidden="true">{show ? 'Hide' : 'Show'}</span>
        </button>
      </div>
      {hint && (
        <p id={hintId} className="mt-1.5 text-xs text-gray-500">
          {hint}
        </p>
      )}
    </div>
  );
}
