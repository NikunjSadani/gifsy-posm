import { Module }                   from '@nestjs/common';
import { ConfigModule }             from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR, APP_FILTER } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { ScheduleModule }           from '@nestjs/schedule';
import { LoggerModule }             from 'nestjs-pino';
import { buildLoggerParams }        from './common/logging/logger.config';
import { buildThrottlerOptions }    from './common/throttle/throttle-identity';

import { AppController }  from './app.controller';
import { AppService }     from './app.service';
import { JwtAuthGuard }   from './common/guards/jwt-auth.guard';
import { RolesGuard }     from './common/guards/roles.guard';
import { PasswordChangeGuard } from './common/guards/password-change.guard';
import { TenantGuard }    from './common/guards/tenant.guard';
import { PermissionGuard } from './common/guards/permission.guard';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter }  from './common/filters/all-exceptions.filter';

import { PrismaModule }        from './prisma/prisma.module';
import { StorageModule }       from './storage/storage.module';
import { TenantModule }        from './tenant/tenant.module';
import { NotificationsModule } from './notifications/notifications.module';
import { AuthModule }          from './auth/auth.module';
import { CaptureModule }       from './capture/capture.module';

// Wave 1 — domain masters + ingestion
import { VendorsModule }       from './vendors/vendors.module';
import { UsersModule }         from './users/users.module';
import { PosmTypesModule }     from './posm-types/posm-types.module';
import { SitesModule }         from './sites/sites.module';

// Wave 2 — recce → approval → installation → audit pipeline + media view
import { CaptureIntegrityModule } from './capture-integrity/capture-integrity.module';
import { RecceModule }        from './recce/recce.module';
import { InstallationModule } from './installation/installation.module';
import { ApprovalModule }     from './approval/approval.module';
import { RecceHoReviewModule } from './recce-ho-review/recce-ho-review.module';
import { AuditReviewModule }  from './audit-review/audit-review.module';
import { HoReviewModule }     from './ho-review/ho-review.module';
import { MediaModule }        from './media/media.module';

// Manual workflow — ad-hoc admin-defined task pipeline (separate from recce→install)
import { ManualModule }       from './manual/manual.module';

// Analytics — read-only reporting over the pipeline (admin dashboard + Vendor-HO console)
import { AnalyticsModule }    from './analytics/analytics.module';

// Reports — per-tenant automated email digest (config + preview + send) + hourly cron
import { ReportsModule }      from './reports/reports.module';
import { SettingsModule }     from './settings/settings.module';

// Element costs — rates (vendor × state × element) + payment reports (docs/plans/ELEMENT-COST-PAYMENTS-PLAN.md)
import { ElementRatesModule } from './element-rates/element-rates.module';
import { PaymentsModule }     from './payments/payments.module';

// Multi-auditor — the Auditor team snapshot (docs/plans/MULTI-AUDITOR-PLAN.md §6)
import { TeamStatsModule }    from './team-stats/team-stats.module';
// Multi-auditor — the split engine (§4; @Global, injected by installation / users / HO review)
import { AuditAssignmentModule } from './audit-assignment/audit-assignment.module';

/**
 * Chassis (Wave 0) + domain masters (Wave 1) + the field pipeline (Wave 2: recce → ASM
 * approval → installation → auditor review, capture integrity, media view). The global APP_GUARD chain
 * (Throttler → JwtAuth → PasswordChange → Roles → Tenant → Permission), the response envelope interceptor,
 * and the exception filter are wired here.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Structured logging — nestjs-pino. JSON to stdout in prod, pretty single-line in dev.
    LoggerModule.forRootAsync({ useFactory: buildLoggerParams }),
    // Background-jobs scaffold — domain cron jobs (report digests) are added per-wave.
    ScheduleModule.forRoot(),
    // Rate limiting — applied globally and keyed PER PERSON: per USER for a verified access token
    // (300/min), login per email, refresh per token. Per-IP limits (anonymous 600/min, login 1,000/min,
    // refresh 3,000/min; env-configurable) are only a flood backstop — on prod the IP is a shared
    // Cloudflare address. See
    // common/throttle/throttle-identity.ts. Skipped ONLY on an explicit dev/test NODE_ENV (fail-closed:
    // an unset/misspelled NODE_ENV keeps throttling ON). Storage = BoundedThrottlerStorage (keys deleted
    // once lapsed, 200k-key cap, no per-hit timers) via the options' `storage`.
    ThrottlerModule.forRoot(buildThrottlerOptions()),
    PrismaModule,
    StorageModule,
    TenantModule,
    NotificationsModule,
    AuthModule,
    CaptureModule,

    // Wave 1 — domain masters + ingestion
    VendorsModule,
    UsersModule,
    PosmTypesModule,
    SitesModule,

    // Wave 2 — recce → approval → installation → audit pipeline + media view
    CaptureIntegrityModule,
    RecceModule,
    InstallationModule,
    ApprovalModule,
    RecceHoReviewModule,
    AuditReviewModule,
    HoReviewModule,
    MediaModule,

    // Manual workflow — ad-hoc admin-defined task pipeline
    ManualModule,

    // Analytics — read-only reporting (admin dashboard + Vendor-HO console)
    AnalyticsModule,

    // Reports — per-tenant automated email digest + hourly cron
    ReportsModule,
    SettingsModule,

    // Element costs — rates + payment reports
    ElementRatesModule,
    PaymentsModule,

    // Multi-auditor — team snapshot
    TeamStatsModule,
    // Multi-auditor — split engine (@Global)
    AuditAssignmentModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Standard response envelope { success, data } / { success, error }.
    { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
    { provide: APP_FILTER,      useClass: AllExceptionsFilter },
    // Rate limiter applied before auth so bots can't enumerate tokens. It verifies the bearer token's
    // signature itself (bucket key only — never authorization), so a forged token gets the IP bucket.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // JWT auth globally — use @Public() to opt out.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Forced change-password gate (after JWT, before Roles): while User.mustChangePassword is true every
    // authenticated route 403s PASSWORD_CHANGE_REQUIRED except @AllowPendingPasswordChange ones.
    { provide: APP_GUARD, useClass: PasswordChangeGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // Tenant chokepoint (after JWT): asserts a tenant is resolved + stamps req.tenantId.
    { provide: APP_GUARD, useClass: TenantGuard },
    // RBAC permission enforcement — ALWAYS fail-closed: any @RequirePermission route is enforced
    // on every request (no env/tenant flag gate). Routes without the decorator (and @Public
    // routes) are unaffected.
    { provide: APP_GUARD, useClass: PermissionGuard },
  ],
})
export class AppModule {}
