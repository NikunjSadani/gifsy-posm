'use client';

/**
 * The Kwality-branded frame for the signed-out / password screens (forgot password, reset password,
 * change password): the same sticky red header + white logo pill + `max-w-md` column as the login page,
 * so these screens read as part of the same sign-in flow. `headerAction` renders at the header's right
 * (e.g. the forced change-password screen's only control, "Log out").
 */

import Image from 'next/image';

export function AuthShell({
  title,
  subtitle,
  headerAction,
  children,
}: {
  title: string;
  subtitle?: React.ReactNode;
  headerAction?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-screen flex flex-col bg-gray-50">
      <header className="bg-[var(--brand-primary)] shadow-lg sticky top-0 z-50">
        <div className="max-w-md mx-auto px-4 py-2.5 flex items-center justify-between gap-3">
          <div className="bg-white rounded-xl px-2 py-1 shadow-sm shrink-0">
            <Image src="/kwality-walls-logo.png" alt="Kwality Wall's" width={52} height={52} priority />
          </div>
          {headerAction ?? (
            <div className="text-right">
              <p className="text-white font-black text-base tracking-wide leading-tight">Field Execution</p>
              <p className="text-[var(--brand-accent)] text-[10px] font-semibold tracking-widest uppercase mt-0.5">
                Elements Vendor App
              </p>
            </div>
          )}
        </div>
      </header>

      <main className="flex-1 w-full max-w-md mx-auto px-6 pb-10">
        <div className="mt-8 mb-6 text-center">
          <h1 className="text-2xl font-bold text-gray-900">{title}</h1>
          {subtitle && <p className="text-gray-500 mt-1 text-sm">{subtitle}</p>}
        </div>
        {children}
        <p className="text-center text-xs text-gray-400 mt-6">Kwality Elements Field Execution</p>
      </main>
    </div>
  );
}

/**
 * A clear, announced error line inside an auth card (role="alert" so screen readers read it out). Give it
 * an `id` so fields can point at it (`aria-describedby`). To re-announce an IDENTICAL message on a repeat
 * failure, render it with a new React `key` each time (a fresh alert node is announced again).
 */
export function AuthError({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <p id={id} role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
      {children}
    </p>
  );
}
