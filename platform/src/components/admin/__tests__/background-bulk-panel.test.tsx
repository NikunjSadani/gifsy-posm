import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react';
import type { BulkJob, BulkJobKind, StartJobResult, UploadProgress } from '@/lib/admin/bulk-jobs';
import { useBulkJobs, type BulkJobStarter } from '@/lib/admin/use-bulk-jobs';
import { BackgroundBulkPanel } from '../background-bulk-panel';
import { RecentBulkJobs, formatJobTime } from '../recent-bulk-jobs';

/* ── fixtures ──────────────────────────────────────────────────────────────── */

const job = (over: Partial<BulkJob>): BulkJob => ({
  id: 'j1',
  kind: 'SITE_UPLOAD',
  status: 'QUEUED',
  fileName: 'outlets.xlsx',
  totalRows: null,
  processedRows: 0,
  created: 0,
  updated: 0,
  skipped: 0,
  errorCount: 0,
  hasResult: false,
  errorMessage: null,
  createdAt: new Date().toISOString(),
  startedAt: null,
  finishedAt: null,
  ...over,
});

const makeFile = (name: string, size: number): File => {
  const f = new File(['x'], name, { type: 'application/octet-stream' });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

const res = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: '',
  json: async () => body,
});

/**
 * fetch router: the recent list returns `listJobs` (a function so tests can change it); GET
 * /api/bulk-jobs/:id returns the next entry of `pollSeq` (the last one repeats).
 */
function mockFetch(opts: { listJobs?: BulkJob[] | (() => BulkJob[]); pollSeq?: Array<BulkJob | 'neterr' | 404> }) {
  const { listJobs = [], pollSeq = [] } = opts;
  let i = 0;
  const fn = vi.fn(async (url: string) => {
    if (url.startsWith('/api/bulk-jobs?')) {
      const jobs = typeof listJobs === 'function' ? listJobs() : listJobs;
      return res(200, { success: true, data: { jobs } });
    }
    if (url.startsWith('/api/bulk-jobs/')) {
      const step = pollSeq[Math.min(i, pollSeq.length - 1)];
      i++;
      if (step === 'neterr') throw new Error('Failed to fetch');
      if (step === 404) return res(404, { success: false, error: 'Not found' });
      return res(200, { success: true, data: step });
    }
    return res(500, { success: false, error: 'unexpected ' + url });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}
const pollCalls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.filter(([u]) => typeof u === 'string' && /^\/api\/bulk-jobs\/[^?]/.test(u)).length;

/** Advance fake time and flush the promise chains it triggers. */
const tick = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};

const ok = (jobId: string) => vi.fn(async () => ({ success: true as const, data: { jobId } }));

function Harness({
  start,
  kind = 'SITE_UPLOAD',
  onFinished,
  showPanel = true,
  onViewRecent,
}: {
  start: BulkJobStarter;
  kind?: BulkJobKind;
  onFinished?: (j: BulkJob) => void;
  showPanel?: boolean;
  onViewRecent?: () => void;
}) {
  const jobs = useBulkJobs(kind, start, onFinished);
  return (
    <>
      {showPanel && (
        <div data-testid="panel">
          <BackgroundBulkPanel templateUrl="/t" jobs={jobs} onViewRecent={onViewRecent} />
        </div>
      )}
      <div data-testid="recent">
        <RecentBulkJobs jobs={jobs} showStartState={!showPanel} />
      </div>
    </>
  );
}

const panel = () => within(screen.getByTestId('panel'));
const actionBtn = (name: RegExp = /^upload$/i) => panel().getByRole('button', { name });
const pickAndStart = (file = makeFile('outlets.xlsx', 1000), name?: RegExp) => {
  fireEvent.change(panel().getByLabelText('Choose an .xlsx file'), { target: { files: [file] } });
  fireEvent.click(actionBtn(name));
};

let hidden = false;
beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ── tests ─────────────────────────────────────────────────────────────────── */

describe('BackgroundBulkPanel + useBulkJobs', () => {
  it('shows the limits copy near the upload control', async () => {
    mockFetch({});
    render(<Harness start={vi.fn()} />);
    await tick();
    expect(
      screen.getByText(/Up to 25,000 rows and 8 MB per file\. Large files run in the background — you can leave this page\./),
    ).toBeInTheDocument();
  });

  it('202 → card polls queued → running (determinate) → succeeded with Created/Updated/Errors + report link, then stops polling', async () => {
    const fetchMock = mockFetch({
      pollSeq: [
        job({ status: 'QUEUED' }),
        job({ status: 'RUNNING', totalRows: null, processedRows: 0 }),
        job({ status: 'RUNNING', totalRows: 17000, processedRows: 8000 }),
        job({ status: 'SUCCEEDED', totalRows: 17000, processedRows: 17000, created: 12000, updated: 4990, skipped: 0, errorCount: 10, hasResult: true }),
      ],
    });
    const start = ok('j1');
    const onFinished = vi.fn();
    render(<Harness start={start} onFinished={onFinished} />);
    await tick();

    pickAndStart();
    await tick();
    expect(start).toHaveBeenCalledTimes(1);
    expect(panel().getByText('Waiting to start…')).toBeInTheDocument();
    expect(actionBtn()).toBeDisabled();
    expect(panel().getByText(/An upload is in progress/)).toBeInTheDocument();

    await tick(2000);
    expect(panel().getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');

    await tick(2000);
    expect(panel().getByText('Processing 8,000 of 17,000 rows')).toBeInTheDocument();
    const bar = panel().getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '8000');
    expect(bar).toHaveAttribute('aria-valuemax', '17000');

    await tick(2000);
    const card = within(panel().getByTestId('bulk-job-card'));
    expect(card.getByText(/Upload finished — 17,000 rows/)).toBeInTheDocument();
    expect(card.getByText('Created:')).toBeInTheDocument();
    expect(card.getByText('12,000')).toBeInTheDocument();
    expect(card.getByText('4,990')).toBeInTheDocument();
    expect(card.queryByText(/Skipped/)).toBeNull(); // upload: no Skipped
    // L7: errors > 0 are red.
    expect(card.getByText('10')).toHaveClass('text-red-700');
    expect(card.getByRole('link', { name: /download report/i })).toHaveAttribute('href', '/api/bulk-jobs/j1/result');
    expect(onFinished).toHaveBeenCalledWith(expect.objectContaining({ status: 'SUCCEEDED' }));
    expect(panel().queryByText(/An upload is in progress/)).toBeNull();

    const after = pollCalls(fetchMock);
    await tick(10_000);
    expect(pollCalls(fetchMock)).toBe(after);
  });

  it('M1: shows "Uploading file (x MB)… n%" as a status while the file is sent; L10: input disabled + double click ignored', async () => {
    mockFetch({ pollSeq: [job({ status: 'QUEUED' })] });
    let progress: UploadProgress | undefined;
    let resolve!: (r: StartJobResult) => void;
    const start = vi.fn((_f: File, p?: UploadProgress) => {
      progress = p;
      return new Promise<StartJobResult>((r) => (resolve = r));
    });
    render(<Harness start={start} />);
    await tick();
    pickAndStart(makeFile('big.xlsx', 2 * 1024 * 1024));
    await tick();
    const line = panel().getByText(/Uploading file \(2\.0 MB\)… — keep this window open until it starts\./);
    expect(line.closest('[role="status"]')).not.toBeNull();
    expect(panel().getByLabelText('Choose an .xlsx file')).toBeDisabled();
    fireEvent.click(actionBtn());
    expect(start).toHaveBeenCalledTimes(1);

    await act(async () => progress!(0.45));
    expect(panel().getByText(/Uploading file \(2\.0 MB\)… 45% — keep this window open until it starts\./)).toBeInTheDocument();

    await act(async () => resolve({ success: true, data: { jobId: 'j1' } }));
    await tick();
    expect(panel().queryByText(/Uploading file/)).toBeNull();
    expect(panel().getByText('Waiting to start…')).toBeInTheDocument();
  });

  it('M2: a start error is not lost when the dialog closes mid-upload (shown in the page section)', async () => {
    mockFetch({});
    let resolve!: (r: StartJobResult) => void;
    const start = vi.fn(() => new Promise<StartJobResult>((r) => (resolve = r)));
    const { rerender } = render(<Harness start={start} />);
    await tick();
    pickAndStart();
    await tick();
    rerender(<Harness start={start} showPanel={false} />);
    // While still sending, the page section shows the transfer status.
    expect(within(screen.getByTestId('recent')).getByText(/Uploading file/)).toBeInTheDocument();
    await act(async () => resolve({ success: false, error: 'The file has more than 25,000 rows.', status: 400 }));
    await tick();
    expect(within(screen.getByTestId('recent')).getByRole('alert')).toHaveTextContent('The file has more than 25,000 rows.');
    // Re-opening the dialog still shows it.
    rerender(<Harness start={start} />);
    expect(panel().getByRole('alert')).toHaveTextContent('The file has more than 25,000 rows.');
  });

  it('M4: after a successful start, focus moves to the progress card heading', async () => {
    mockFetch({ pollSeq: [job({ status: 'QUEUED' })] });
    render(<Harness start={ok('j1')} />);
    await tick();
    pickAndStart();
    await tick();
    const heading = panel().getByRole('heading', { name: 'Waiting to start…' });
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(document.activeElement).toBe(heading);
  });

  it('FAILED shows the error message and "Try again" resets the panel', async () => {
    mockFetch({ pollSeq: [job({ status: 'FAILED', errorMessage: 'Job timed out — please retry.' })] });
    render(<Harness start={ok('j1')} />);
    await tick();
    pickAndStart();
    await tick();
    expect(panel().getByText('Job timed out — please retry.')).toBeInTheDocument();
    fireEvent.click(panel().getByRole('button', { name: /try again/i }));
    await tick();
    expect(panel().queryByText('Job timed out — please retry.')).toBeNull();
    expect(panel().getByLabelText('Choose an .xlsx file')).not.toBeDisabled();
  });

  it('409 (with data.jobId) shows the message, switches to that job, and L6 clears the alert when it finishes', async () => {
    const fetchMock = mockFetch({
      pollSeq: [
        job({ id: 'other', status: 'RUNNING', totalRows: 5000, processedRows: 1000 }),
        job({ id: 'other', status: 'SUCCEEDED', totalRows: 5000, processedRows: 5000, created: 5000 }),
      ],
    });
    const start = vi.fn(async () => ({
      success: false as const,
      error: 'An outlet upload is already running for this tenant.',
      status: 409,
      jobId: 'other',
    }));
    render(<Harness start={start} />);
    await tick();
    pickAndStart();
    await tick();
    expect(fetchMock).toHaveBeenCalledWith('/api/bulk-jobs/other', expect.anything());
    expect(panel().getByRole('alert')).toHaveTextContent('An outlet upload is already running for this tenant.');
    expect(panel().getByText('Processing 1,000 of 5,000 rows')).toBeInTheDocument();
    expect(actionBtn()).toBeDisabled();
    await tick(2000);
    expect(panel().getByText(/Upload finished — 5,000 rows/)).toBeInTheDocument();
    expect(panel().queryByRole('alert')).toBeNull();
  });

  it('rejects a file larger than 8 MB or not .xlsx before sending', async () => {
    mockFetch({});
    const start = vi.fn();
    render(<Harness start={start} />);
    await tick();
    const input = panel().getByLabelText('Choose an .xlsx file');

    fireEvent.change(input, { target: { files: [makeFile('big.xlsx', 8 * 1024 * 1024 + 1)] } });
    expect(panel().getByRole('alert')).toHaveTextContent(/larger than 8 MB/);
    expect(actionBtn()).toBeDisabled();

    fireEvent.change(input, { target: { files: [makeFile('old.xls', 1000)] } });
    expect(panel().getByRole('alert')).toHaveTextContent(/\.xlsx file/);

    fireEvent.change(input, { target: { files: [makeFile('data.csv', 1000)] } });
    expect(panel().getByRole('alert')).toHaveTextContent(/\.xlsx file/);
    expect(start).not.toHaveBeenCalled();
  });

  it('shows a 400 / network start error from the server', async () => {
    mockFetch({});
    const start = vi.fn(async () => ({ success: false as const, error: 'The file has more than 25,000 rows.', status: 400 }));
    render(<Harness start={start} />);
    await tick();
    pickAndStart();
    await tick();
    expect(panel().getByRole('alert')).toHaveTextContent('The file has more than 25,000 rows.');
    expect(screen.queryByTestId('bulk-job-card')).toBeNull();
  });

  it('stops polling on unmount', async () => {
    const fetchMock = mockFetch({ pollSeq: [job({ status: 'RUNNING', totalRows: 100, processedRows: 10 })] });
    const { unmount } = render(<Harness start={ok('j1')} />);
    await tick();
    pickAndStart();
    await tick();
    await tick(2000);
    const before = pollCalls(fetchMock);
    expect(before).toBeGreaterThanOrEqual(2);
    unmount();
    await tick(20_000);
    expect(pollCalls(fetchMock)).toBe(before);
  });

  it('backs off on network errors and recovers', async () => {
    const fetchMock = mockFetch({
      pollSeq: ['neterr', 'neterr', job({ status: 'RUNNING', totalRows: 10, processedRows: 5 })],
    });
    render(<Harness start={ok('j1')} />);
    await tick();
    pickAndStart();
    await tick();
    expect(pollCalls(fetchMock)).toBe(1);
    expect(panel().getByText(/Connection problem while checking progress/)).toBeInTheDocument();
    await tick(2000);
    expect(pollCalls(fetchMock)).toBe(1);
    await tick(2000);
    expect(pollCalls(fetchMock)).toBe(2);
    await tick(8000);
    expect(pollCalls(fetchMock)).toBe(3);
    expect(panel().getByText('Processing 5 of 10 rows')).toBeInTheDocument();
    expect(screen.queryByText(/Connection problem/)).toBeNull();
    expect(actionBtn()).toBeDisabled();
  });

  it('L12: polls every ~10 s while the tab is hidden, and immediately when it becomes visible', async () => {
    const fetchMock = mockFetch({ pollSeq: [job({ status: 'RUNNING', totalRows: 100, processedRows: 10 })] });
    render(<Harness start={ok('j1')} />);
    await tick();
    pickAndStart();
    await tick();
    expect(pollCalls(fetchMock)).toBe(1);
    hidden = true;
    await tick(2000); // the timer armed while visible fires once
    expect(pollCalls(fetchMock)).toBe(2);
    await tick(9000);
    expect(pollCalls(fetchMock)).toBe(2); // hidden → no poll before 10 s
    await tick(1000);
    expect(pollCalls(fetchMock)).toBe(3);
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await tick();
    expect(pollCalls(fetchMock)).toBe(4);
  });

  it('stops polling on 404', async () => {
    const fetchMock = mockFetch({ pollSeq: [404] });
    render(<Harness start={ok('j1')} />);
    await tick();
    pickAndStart();
    await tick();
    expect(panel().getByText('This upload could not be found.')).toBeInTheDocument();
    await tick(30_000);
    expect(pollCalls(fetchMock)).toBe(1);
  });

  it('never shows a previous job’s progress for a new job', async () => {
    const fn = vi.fn(async (url: string) => {
      if (url.startsWith('/api/bulk-jobs?')) return res(200, { success: true, data: { jobs: [] } });
      if (url === '/api/bulk-jobs/j1') return res(200, { success: true, data: job({ id: 'j1', status: 'SUCCEEDED', totalRows: 3, processedRows: 3, created: 3 }) });
      if (url === '/api/bulk-jobs/j2') return new Promise(() => {});
      return res(500, {});
    });
    vi.stubGlobal('fetch', fn);
    const ids = ['j1', 'j2'];
    const start = vi.fn(async () => ({ success: true as const, data: { jobId: ids.shift()! } }));
    render(<Harness start={start} />);
    await tick();
    pickAndStart();
    await tick();
    expect(panel().getByText(/Upload finished — 3 rows/)).toBeInTheDocument();
    pickAndStart();
    await tick();
    expect(screen.queryByText(/Upload finished/)).toBeNull();
    expect(panel().getByText('Waiting to start…')).toBeInTheDocument();
  });

  it('L9: Dismiss clears a finished card; L11: the finished card links to #recent-uploads', async () => {
    mockFetch({ pollSeq: [job({ status: 'SUCCEEDED', totalRows: 2, processedRows: 2, created: 2, errorCount: 0 })] });
    const onViewRecent = vi.fn();
    render(<Harness start={ok('j1')} onViewRecent={onViewRecent} />);
    await tick();
    pickAndStart();
    await tick();
    const card = within(panel().getByTestId('bulk-job-card'));
    // L7: zero errors are grey, not red.
    expect(card.getByText('Errors:').nextElementSibling).not.toHaveClass('text-red-700');
    const view = card.getByRole('link', { name: /view in recent uploads/i });
    expect(view).toHaveAttribute('href', '#recent-uploads');
    fireEvent.click(view);
    expect(onViewRecent).toHaveBeenCalled();
    expect(screen.getByRole('region', { name: 'Recent uploads' })).toHaveAttribute('id', 'recent-uploads');
    fireEvent.click(card.getByRole('button', { name: /dismiss/i }));
    await tick();
    expect(panel().queryByTestId('bulk-job-card')).toBeNull();
  });
});

describe('Deactivate flow (SITE_DEACTIVATE)', () => {
  it('M3/M5: Deactivated / Already inactive / Errors labels and no "upload" wording', async () => {
    mockFetch({
      pollSeq: [
        job({ kind: 'SITE_DEACTIVATE', status: 'RUNNING', totalRows: 10, processedRows: 4 }),
        job({ kind: 'SITE_DEACTIVATE', status: 'SUCCEEDED', totalRows: 10, processedRows: 10, created: 0, updated: 7, skipped: 2, errorCount: 1, hasResult: true }),
      ],
    });
    render(<Harness kind="SITE_DEACTIVATE" start={ok('j1')} />);
    await tick();
    expect(screen.getByText('No deactivations yet.')).toBeInTheDocument();
    pickAndStart(undefined, /deactivate outlets/i);
    await tick();
    // Running: busy note + running hint use the deactivation noun.
    expect(panel().getByText(/A deactivation is in progress/)).toBeInTheDocument();
    expect(panel().getByText(/the deactivation keeps running/)).toBeInTheDocument();
    const runningText = screen.getByTestId('panel').textContent ?? '';
    const withoutLimits = runningText.replace(/Download template/, '');
    expect(withoutLimits).not.toMatch(/\bupload\b/i);

    await tick(2000);
    const card = within(panel().getByTestId('bulk-job-card'));
    expect(card.getByText(/Deactivation finished — 10 rows/)).toBeInTheDocument();
    expect(card.getByText('Deactivated:').nextElementSibling).toHaveTextContent('7');
    expect(card.getByText('Already inactive:').nextElementSibling).toHaveTextContent('2');
    expect(card.getByText('Errors:').nextElementSibling).toHaveTextContent('1');
    expect(card.queryByText(/Created|Updated|Skipped/)).toBeNull();
    // Recent list uses the same labels.
    expect(screen.getByRole('region', { name: 'Recent bulk deactivations' })).toHaveAttribute('id', 'recent-deactivations');
  });

  it('M5: poll errors use the deactivation noun', async () => {
    mockFetch({ pollSeq: [404] });
    render(<Harness kind="SITE_DEACTIVATE" start={ok('j1')} />);
    await tick();
    pickAndStart(undefined, /deactivate outlets/i);
    await tick();
    expect(panel().getByText('This deactivation could not be found.')).toBeInTheDocument();
  });
});

describe('RecentBulkJobs', () => {
  it('lists recent jobs (when/file/by/status/counts/report); a running job blocks the upload + shows its card', async () => {
    const list = [
      job({ id: 'r1', status: 'RUNNING', fileName: 'big.xlsx', totalRows: 17000, processedRows: 8000 }),
      job({ id: 's1', status: 'SUCCEEDED', fileName: 'ok.xlsx', created: 5, updated: 2, skipped: 1, errorCount: 0, hasResult: true, createdByName: 'Asha' }),
      job({ id: 'f1', status: 'FAILED', fileName: 'bad.xlsx', errorMessage: 'Timed out — please retry.' }),
    ];
    mockFetch({ listJobs: list, pollSeq: [list[0]] });
    render(<Harness start={vi.fn()} />);
    await tick();
    await tick();

    const recent = within(screen.getByRole('region', { name: 'Recent uploads' }));
    expect(recent.getByText('ok.xlsx')).toBeInTheDocument();
    expect(recent.getByText(/by Asha/)).toBeInTheDocument();
    expect(recent.getByText('Created 5')).toBeInTheDocument();
    expect(recent.queryByText(/Skipped/)).toBeNull();
    expect(recent.getByText('Timed out — please retry.')).toBeInTheDocument();
    expect(recent.getByRole('link', { name: /download report for ok\.xlsx/i })).toHaveAttribute('href', '/api/bulk-jobs/s1/result');
    expect(actionBtn()).toBeDisabled();
    expect(panel().getByLabelText('Choose an .xlsx file')).toBeDisabled();
    expect(panel().getByText(/An upload is in progress/)).toBeInTheDocument();
    expect(recent.getByText('Processing 8,000 of 17,000 rows')).toBeInTheDocument();
  });

  it('shows an empty state when there are no jobs', async () => {
    mockFetch({ listJobs: [] });
    render(<Harness start={vi.fn()} />);
    await tick();
    expect(screen.getByText('No uploads yet.')).toBeInTheDocument();
    expect(screen.queryByText(/An upload is in progress/)).toBeNull();
  });

  it('L8: times are shown in India time regardless of the machine zone', () => {
    // 18:30 UTC = 00:00 IST the next day.
    const s = formatJobTime('2026-11-13T18:30:00Z');
    expect(s).toMatch(/14 Nov/);
    expect(s).toMatch(/12:00\s?am/i);
  });
});
