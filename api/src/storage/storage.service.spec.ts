import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { StorageService } from './storage.service';

describe('StorageService (local driver) — readIfExists', () => {
  let root: string;
  let svc: StorageService;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'posm-storage-'));
    const config = { get: (k: string) => ({ STORAGE_DRIVER: 'local', LOCAL_STORAGE_DIR: root } as Record<string, string>)[k] };
    svc = new StorageService(config as unknown as ConfigService);
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('returns null QUIETLY for a missing object (a cache miss is not an error)', async () => {
    const warn = jest.spyOn((svc as unknown as { logger: { warn: () => void } }).logger, 'warn');
    await expect(svc.readIfExists('posm-media-derived/c1/x/thumb400-v1-abc')).resolves.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('round-trips bytes + content type written by uploadFile', async () => {
    await svc.uploadFile(Buffer.from('jpg'), 'posm-media-derived/c1/x/thumb400-v1-abc', 'image/jpeg');
    await expect(svc.readIfExists('posm-media-derived/c1/x/thumb400-v1-abc')).resolves.toEqual({
      bytes: Buffer.from('jpg'),
      contentType: 'image/jpeg',
    });
  });

  it('refuses a key that escapes the storage root', async () => {
    await expect(svc.readIfExists('../outside')).rejects.toThrow('Invalid object key');
  });

  it.each([
    ['a trailing dot', 'posm-media/c1/2026-10/uuid-a.'],
    ['a trailing space', 'posm-media/c1/2026-10/uuid-a.jpg '],
    ['a dots+space segment', 'posm-media/c1/.. /c2/x.jpg'],
  ])('LOCAL driver refuses a segment with %s (Windows silently trims it → aliases another object)', async (_l, key) => {
    await expect(svc.readIfExists(key)).rejects.toThrow('Invalid object key');
    await expect(svc.downloadBytes(key)).resolves.toBeNull();
  });
});

describe('StorageService.generateKey — every produced key is a clean path', () => {
  const svc = new StorageService({ get: (k: string) => (k === 'STORAGE_DRIVER' ? 'local' : undefined) } as unknown as ConfigService);

  it.each([
    ['photo.jpg', /-photo\.jpg$/],
    ['IMG 2026 (1).JPG', /-IMG_2026__1_\.JPG$/],
    ['photo.', /-photo$/],
    ['photo.jpg ', /-photo\.jpg$/],
    ['photo.jp g', /-photo\.jpg$/],
    ['फ़ोटो.jpg', /-[_]+\.jpg$/],
    ['noext', /-noext$/],
  ])('%p → a key with no trailing dot/space and only [A-Za-z0-9._-] in the name', (name, re) => {
    const key = svc.generateKey('posm-media/c1', name);
    expect(key).toMatch(/^posm-media\/c1\/\d{4}-\d{2}\/[0-9a-f-]{36}-/);
    expect(key).toMatch(re);
    const last = key.split('/').pop()!;
    expect(last).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(last).not.toMatch(/[. ]$/);
  });
});
