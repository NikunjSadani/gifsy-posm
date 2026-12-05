import { NestFactory }           from '@nestjs/core';
import { ValidationPipe, Logger, VersioningType } from '@nestjs/common';
import { ConfigService }          from '@nestjs/config';
import helmet                     from 'helmet';
import { json, urlencoded }       from 'express';
import { Logger as PinoLogger }   from 'nestjs-pino';
import { AppModule }              from './app.module';
import { configuredProxySecret }  from './common/throttle/client-ip';
import { noStoreMiddleware }      from './common/http/no-store';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // Fail fast in production if a REQUIRED secret is missing, instead of booting into a
  // half-working state (DB calls failing / tokens unsignable). Cloud Run binds these from
  // Secret Manager; a missing/unbound secret should crash the revision at startup so the
  // rollout never goes healthy. (JwtStrategy also guards JWT_SECRET — this is the earlier,
  // clearer check.) Non-production (dev/test/CI) is unaffected.
  if (process.env.NODE_ENV === 'production') {
    const missing = ['DATABASE_URL', 'JWT_SECRET'].filter((k) => !process.env[k]?.trim());
    if (missing.length) {
      throw new Error(`Missing required environment variable(s) in production: ${missing.join(', ')}`);
    }
    // NOT fatal: without the frontend↔API shared secret the API simply never trusts the forwarded
    // client-IP header (common/throttle/client-ip.ts) → per-IP throttles key on the frontend's address
    // (shared by every user), exactly the pre-fix behaviour. Warn once so it's visible in the logs.
    if (!configuredProxySecret()) {
      logger.warn(
        'PROXY_SHARED_SECRET is not set — the forwarded client IP is ignored; per-IP rate limits ' +
          'key on the frontend address (shared by all users). Bind posm-<env>-proxy-shared-secret.',
      );
    }
  }

  // bodyParser:false → we install our own json/urlencoded parsers with a raised limit. The
  // Express default is 100 kB, which a large admin bulk-upload (site/vendor master — hundreds
  // of rows of JSON) exceeds. Cloud Run caps the request at 32 MB, so 25 MB is a safe ceiling.
  // Multipart file uploads are unaffected (multer parses those independently).
  const app = await NestFactory.create(AppModule, { bodyParser: false });

  // Trust proxy so `req.ip` (and the per-IP rate limiter) resolve to the REAL client behind the
  // edge (Cloud Run / Cloudflare). TRUST_PROXY_HOPS is the number of trusted hops — set it to the
  // exact hop count per env (e.g. Cloud Run = 1; + a Cloudflare worker = 2). Default 0 = trust no
  // proxy (local), so a client-supplied X-Forwarded-For can never spoof its IP to evade throttling.
  // ⚠️ A wrong value makes the throttle either spoofable (too high) or coarse (too low) — set it
  // deliberately at deploy time; see DEPLOY-ENV-VARS.md.
  // NOTE: browser traffic reaches the API via the Next frontend, so `req.ip` is the frontend's
  // address either way; the REAL client IP arrives in a secret-authenticated header instead
  // (common/throttle/client-ip.ts). Leave this unset in cloud — the API is publicly reachable, so a
  // trusted X-Forwarded-For would be spoofable by any direct caller.
  const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
  if (Number.isFinite(trustProxyHops) && trustProxyHops > 0) {
    (app.getHttpAdapter().getInstance() as { set: (k: string, v: unknown) => void }).set(
      'trust proxy',
      trustProxyHops,
    );
  }

  // Structured logging — route all Nest logs through nestjs-pino so framework + application
  // logs share one JSON stream. flushLogs() drains buffered bootstrap logs before serving.
  app.useLogger(app.get(PinoLogger));
  app.flushLogs();

  app.use(json({ limit: '25mb' }));
  app.use(urlencoded({ extended: true, limit: '25mb' }));

  // URI versioning — feature controllers serve under /v1 (default version). AppController
  // (/, /health) is VERSION_NEUTRAL so liveness probes stay unversioned.
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  const config = app.get(ConfigService);

  // ── Security headers (Helmet) ────────────────────────────────────────────
  app.use(helmet());
  // Every API response defaults to `Cache-Control: private, no-store` (+ Pragma) so no edge cache
  // (Cloudflare) can ever store an auth-gated response or file download. Routes may override with
  // another PRIVATE policy (media view: `private, max-age=300`). See common/http/no-store.ts.
  app.use(noStoreMiddleware);

  // ── CORS ────────────────────────────────────────────────────────────────
  // Allow the configured frontend origin(s). Set CORS_ORIGINS in .env (comma-separated).
  const rawOrigins = config.get<string>('CORS_ORIGINS') ?? 'http://localhost:3000';
  const allowedOrigins = rawOrigins.split(',').map((o) => o.trim());
  app.enableCors({
    origin:      allowedOrigins,
    methods:     ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });

  // ── Global validation pipe ───────────────────────────────────────────────
  // whitelist:true strips unknown fields; forbidNonWhitelisted:true returns 400 instead of
  // silently stripping; transform + enableImplicitConversion coerce DTO types.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist:              true,
      forbidNonWhitelisted:   true,
      transform:              true,
      transformOptions:       { enableImplicitConversion: true },
    }),
  );

  const port = config.get<number>('PORT') ?? 4000;
  await app.listen(port);
  logger.log(`API listening on port ${port}`);
  logger.log(`CORS origins: ${allowedOrigins.join(', ')}`);
}

bootstrap();
