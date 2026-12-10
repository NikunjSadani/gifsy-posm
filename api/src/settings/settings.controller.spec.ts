// SettingsController @Roles — the full capture config (GET/PUT /settings/capture) stays admin-only;
// the read-only field policy (GET /settings/capture/field) is also open to the field roles so the
// capture screens can match the tenant's GPS-accuracy cap. Never AUDITOR / ASM / AUDITOR_ADMIN.
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SettingsController } from './settings.controller';
import { RolesGuard } from '../common/guards/roles.guard';
import type { SettingsService } from './settings.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';

const guard = new RolesGuard(new Reflector());
const proto = SettingsController.prototype as unknown as Record<string, unknown>;
const ctx = (role: string, h: string) =>
  ({ getHandler: () => proto[h], getClass: () => SettingsController, switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }) }) as never;

describe('SettingsController @Roles', () => {
  it('GET /settings/capture/field: VENDOR_FIELD, VENDOR_HO, CLIENT_ADMIN, GIFSY_ADMIN allowed', () => {
    for (const role of ['VENDOR_FIELD', 'VENDOR_HO', 'CLIENT_ADMIN', 'GIFSY_ADMIN']) {
      expect(guard.canActivate(ctx(role, 'getFieldCapture'))).toBe(true);
    }
  });

  it('GET /settings/capture/field: other roles refused', () => {
    for (const role of ['ASM', 'AUDITOR', 'AUDITOR_ADMIN']) {
      expect(() => guard.canActivate(ctx(role, 'getFieldCapture'))).toThrow(ForbiddenException);
    }
  });

  it('the full admin config (get/put) stays CLIENT_ADMIN / GIFSY_ADMIN only', () => {
    for (const h of ['getCapture', 'putCapture']) {
      for (const role of ['VENDOR_FIELD', 'VENDOR_HO', 'ASM', 'AUDITOR', 'AUDITOR_ADMIN']) {
        expect(() => guard.canActivate(ctx(role, h))).toThrow(ForbiddenException);
      }
      expect(guard.canActivate(ctx('CLIENT_ADMIN', h))).toBe(true);
    }
  });

  it('getFieldCapture delegates with the caller (tenant comes from the JWT, not the request)', async () => {
    const svc = { getFieldCapturePolicy: jest.fn().mockResolvedValue({ geoFenceEnabled: true, maxAccuracyMeters: 40 }) };
    const ctrl = new SettingsController(svc as unknown as SettingsService);
    const u = { sub: 'u1', role: 'VENDOR_FIELD', clientId: 'c1' } as JwtPayload;
    await expect(ctrl.getFieldCapture(u)).resolves.toEqual({ geoFenceEnabled: true, maxAccuracyMeters: 40 });
    expect(svc.getFieldCapturePolicy).toHaveBeenCalledWith(u);
  });
});
