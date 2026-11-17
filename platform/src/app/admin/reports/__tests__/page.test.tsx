import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

// Lint-fix regression (react-hooks/set-state-in-effect): the spinner/clear-error step for the
// config + preview loads moved from the fetch (called from the mount effect) into the Retry /
// Refresh handlers. Pin that both still show their loading state again before the refetch lands.

const { fetchConfigMock, fetchPreviewMock } = vi.hoisted(() => ({
  fetchConfigMock: vi.fn(),
  fetchPreviewMock: vi.fn(),
}));
vi.mock('@/lib/reports/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/reports/api')>()),
  fetchConfig: () => fetchConfigMock(),
  fetchPreview: () => fetchPreviewMock(),
  saveConfig: vi.fn(),
  sendTest: vi.fn(),
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import AdminReportsPage from '../page';

const CONFIG = {
  enabled: true,
  recipients: ['ops@example.com'],
  sendHourLocal: 9,
  staleRecceHours: 24,
  staleInstallHours: 48,
  asmRecceReminders: { enabled: false, thresholdHours: 24, reminderIntervalHours: 24 },
};
const PREVIEW = { html: '<p>digest</p>', counts: { a: 1 } };

beforeEach(() => {
  fetchConfigMock.mockReset();
  fetchPreviewMock.mockReset();
});
afterEach(cleanup);

describe('Email reports — no dev-only copy shown to real admins', () => {
  it('the test-send note is honest (handed to the mailer ≠ delivered) and never mentions local dev', async () => {
    fetchConfigMock.mockResolvedValue({ success: true, data: CONFIG });
    fetchPreviewMock.mockResolvedValue({ success: true, data: PREVIEW });
    render(<AdminReportsPage />);
    expect(await screen.findByDisplayValue('ops@example.com')).toBeInTheDocument();
    expect(
      screen.getByText(
        'A test send hands the digest to the mailer for the saved recipients. A success means it was handed over — not that it reached an inbox.',
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Send test now/ }));
    expect(
      await screen.findByText(
        'This hands the digest to the mailer for the 1 saved recipient. A success means it was handed over — not that it was delivered.',
      ),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/local dev|log-only/i);
  });
});

describe('Email reports — Retry / Refresh', () => {
  it('config Retry shows "Loading settings…" (error cleared) before the refetch lands', async () => {
    fetchConfigMock.mockResolvedValueOnce({ success: false, error: 'Config down' });
    fetchPreviewMock.mockResolvedValue({ success: true, data: PREVIEW });
    render(<AdminReportsPage />);
    expect(screen.getByText('Loading settings…')).toBeInTheDocument();
    expect(await screen.findByText(/Config down/)).toBeInTheDocument();

    let resolve!: (v: unknown) => void;
    fetchConfigMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    expect(screen.getByText('Loading settings…')).toBeInTheDocument();
    expect(screen.queryByText(/Config down/)).toBeNull();

    resolve({ success: true, data: CONFIG });
    expect(await screen.findByDisplayValue('ops@example.com')).toBeInTheDocument();
  });

  it('preview Refresh shows "Rendering preview…" (error cleared) before the refetch lands', async () => {
    fetchConfigMock.mockResolvedValue({ success: true, data: CONFIG });
    fetchPreviewMock.mockResolvedValueOnce({ success: false, error: 'Preview down' });
    render(<AdminReportsPage />);
    expect(await screen.findByText(/Preview down/)).toBeInTheDocument();

    let resolve!: (v: unknown) => void;
    fetchPreviewMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    expect(screen.getByText('Rendering preview…')).toBeInTheDocument();
    expect(screen.queryByText(/Preview down/)).toBeNull();

    resolve({ success: true, data: PREVIEW });
    expect(await screen.findByTitle('Digest preview')).toBeInTheDocument();
  });
});
