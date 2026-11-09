import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { InstallPrompt } from '../install-prompt';

// Lint-fix regression: the persisted dismissal + the device/standalone detection are now read via
// useSyncExternalStore (instead of setState in mount effects). Pin the banner's behaviour.
// jsdom: no matchMedia, non-iOS UA → installable only once beforeinstallprompt fires.

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function fireInstallable() {
  const evt = Object.assign(new Event('beforeinstallprompt'), {
    prompt: () => Promise.resolve(),
    userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
  });
  await act(async () => {
    window.dispatchEvent(evt);
  });
}

describe('InstallPrompt', () => {
  it('stays hidden until the browser says the app is installable, then shows the banner', async () => {
    render(<InstallPrompt />);
    expect(screen.queryByText('Install the field app')).toBeNull();
    await fireInstallable();
    expect(screen.getByText('Install the field app')).toBeInTheDocument();
  });

  it('Dismiss hides the banner and persists the dismissal', async () => {
    render(<InstallPrompt />);
    await fireInstallable();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss install prompt' }));
    expect(screen.queryByText('Install the field app')).toBeNull();
    expect(localStorage.getItem('posm.pwa.install.dismissed')).toBe('1');
  });

  it('a previously-persisted dismissal keeps the banner hidden', async () => {
    localStorage.setItem('posm.pwa.install.dismissed', '1');
    render(<InstallPrompt />);
    await fireInstallable();
    expect(screen.queryByText('Install the field app')).toBeNull();
  });
});
