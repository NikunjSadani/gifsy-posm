import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import toast from 'react-hot-toast';

const downloadFile = vi.fn();
vi.mock('@/lib/download-file', () => ({ downloadFile: (...a: unknown[]) => downloadFile(...a) }));

import { ExportButton } from '../ExportButton';

afterEach(() => {
  cleanup();
  downloadFile.mockReset();
  vi.restoreAllMocks();
});

describe('ExportButton', () => {
  it('downloads the full outlet report, shows "Preparing…" while busy, then a success toast', async () => {
    const ok = vi.spyOn(toast, 'success').mockImplementation(() => '');
    let resolve!: (v: string | null) => void;
    downloadFile.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<ExportButton />);
    fireEvent.click(screen.getByRole('button', { name: /export to excel/i }));
    const busy = await screen.findByRole('button', { name: /preparing/i });
    expect(busy).toBeDisabled();
    expect(downloadFile.mock.calls[0][0]).toMatch(/^\/api\/analytics\/drilldown\.xlsx\?metric=total-outlets/);
    resolve(null);
    await waitFor(() => expect(ok).toHaveBeenCalledWith('Your Excel report is downloading'));
    expect(screen.getByRole('button', { name: /export to excel/i })).toBeEnabled();
  });

  it('shows the error as a toast when the download fails (never silent)', async () => {
    const bad = vi.spyOn(toast, 'error').mockImplementation(() => '');
    downloadFile.mockResolvedValue('Download failed (500). Please try again.');
    render(<ExportButton />);
    fireEvent.click(screen.getByRole('button', { name: /export to excel/i }));
    await waitFor(() => expect(bad).toHaveBeenCalledWith('Download failed (500). Please try again.'));
  });
});
