import { BadRequestException, ConflictException, ArgumentsHost } from '@nestjs/common';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { cuid, isCuid } from '../common/cuid';
import { cellText } from './xlsx-stream-reader';
import { markCrashed } from '../bulk-worker';
import { BULK_SAVE_FAILED_MESSAGE } from './bulk-jobs.constants';

describe('bulk-worker markCrashed (worker died before/while running)', () => {
  it('status-guarded: only a QUEUED/RUNNING job becomes FAILED (a finished job is never overwritten)', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    await markCrashed({ bulkJob: { updateMany } }, 'j1');
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'j1', status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'FAILED', errorMessage: BULK_SAVE_FAILED_MESSAGE, finishedAt: expect.any(Date) },
    });
  });

  it('never throws (the DB may be what failed — the read-time expiry is the backstop)', async () => {
    const updateMany = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(markCrashed({ bulkJob: { updateMany } }, 'j1')).resolves.toBeUndefined();
  });
});

function run(exception: unknown) {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const host = { switchToHttp: () => ({ getResponse: () => ({ status }) }) } as unknown as ArgumentsHost;
  new AllExceptionsFilter().catch(exception, host);
  return { status: status.mock.calls[0][0], body: json.mock.calls[0][0] };
}

describe('AllExceptionsFilter — optional `data` on an error', () => {
  it('a 409 carrying data → { success:false, error, data }', () => {
    const r = run(new ConflictException({ message: 'An upload is already in progress', data: { jobId: 'j9' } }));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ success: false, error: 'An upload is already in progress', data: { jobId: 'j9' } });
  });

  it('every other error keeps the exact { success:false, error } shape', () => {
    expect(run(new BadRequestException('bad')).body).toEqual({ success: false, error: 'bad' });
    expect(run(new ConflictException('dup')).body).toEqual({ success: false, error: 'dup' });
    expect(run(new Error('boom')).body).toEqual({ success: false, error: 'Internal server error' });
  });
});

describe('cuid() — the Prisma @default(cuid()) id format', () => {
  it('produces 25-char "c…" ids that pass Prisma\'s isCuid check, unique across 10k calls', () => {
    const ids = Array.from({ length: 10_000 }, () => cuid());
    for (const id of ids.slice(0, 50)) {
      expect(isCuid(id)).toBe(true);
      expect(id).toHaveLength(25);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('cellText — matches the old SheetJS raw stringification', () => {
  it.each([
    [12.9, '12.9'], [560001, '560001'], [true, 'true'], ['  x ', '  x '], [null, ''], [undefined, ''],
    [{ richText: [{ text: 'a' }, { text: 'b' }] }, 'ab'],
    [{ formula: 'A1+1', result: 5 }, '5'],
    [{ text: 'link', hyperlink: 'http://x' }, 'link'],
    [{ error: '#N/A' }, '#N/A'],
    [new Date(Date.UTC(2026, 0, 1)), '46023'],
  ])('%p → %p', (v, want) => expect(cellText(v)).toBe(want));
});
