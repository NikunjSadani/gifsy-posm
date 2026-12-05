// Every API response defaults to `Cache-Control: private, no-store` + `Pragma: no-cache` — checked on a
// REAL Nest HTTP server (ephemeral port) for a JSON route, file downloads (StreamableFile .xlsx, the
// way payments / rates / outlet-execution / drill-down exports are served) and an error; a route that
// sets its own PRIVATE policy (the media view's `private, max-age=300`) keeps it.
import { Controller, Get, Header, NotFoundException, StreamableFile, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NO_STORE_CACHE_CONTROL, noStoreMiddleware } from './no-store';

@Controller()
class ProbeController {
  @Get('json')
  json() {
    return { ok: true };
  }

  @Get('payments/reports/abc.xlsx')
  xlsx() {
    return new StreamableFile(Buffer.from('PK-fake-xlsx'), {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: 'attachment; filename="payment-report-PR-0001.xlsx"',
    });
  }

  @Get('reports/outlet-execution.pptx')
  pptx() {
    return new StreamableFile(Buffer.from('pptx'), { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
  }

  @Get('media/view')
  @Header('Cache-Control', 'private, max-age=300')
  media() {
    return new StreamableFile(Buffer.from('jpeg'), { type: 'image/jpeg' });
  }

  @Get('missing')
  missing() {
    throw new NotFoundException('nope');
  }
}

describe('noStoreMiddleware (global default caching policy)', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
    app = mod.createNestApplication();
    app.use(noStoreMiddleware); // exactly as main.ts wires it
    await app.listen(0);
    base = await app.getUrl();
    base = base.replace('[::1]', 'localhost');
  });
  afterAll(async () => app?.close());

  it.each(['/json', '/payments/reports/abc.xlsx', '/reports/outlet-execution.pptx', '/missing'])(
    '%s → private, no-store + Pragma: no-cache',
    async (path) => {
      const res = await fetch(`${base}${path}`);
      expect(res.headers.get('cache-control')).toBe(NO_STORE_CACHE_CONTROL);
      expect(res.headers.get('pragma')).toBe('no-cache');
    },
  );

  it('a route with its own PRIVATE policy keeps it (media view) — never public', async () => {
    const res = await fetch(`${base}/media/view`);
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');
    expect(res.headers.get('cache-control')).not.toMatch(/public/);
  });

  it('main.ts wires the middleware', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'main.ts'), 'utf8');
    expect(src).toMatch(/app\.use\(noStoreMiddleware\)/);
  });
});
