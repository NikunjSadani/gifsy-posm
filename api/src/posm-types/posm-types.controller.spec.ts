// PosmTypesController @Roles — the element-type catalogue is READ-ONLY reference data for the field,
// ASM and audit roles (incl. AUDITOR_ADMIN, who enters element rates per type — multi-auditor plan §5);
// create / update / delete stay CLIENT_ADMIN / GIFSY_ADMIN only.
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PosmTypesController } from './posm-types.controller';
import { RolesGuard } from '../common/guards/roles.guard';

const guard = new RolesGuard(new Reflector());
const proto = PosmTypesController.prototype as unknown as Record<string, unknown>;
const ctx = (role: string, h: string) =>
  ({ getHandler: () => proto[h], getClass: () => PosmTypesController, switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }) }) as never;
const writeHandlers = Object.getOwnPropertyNames(PosmTypesController.prototype).filter(
  (h) => h !== 'constructor' && h !== 'list' && h !== 'get',
);

describe('PosmTypesController @Roles', () => {
  it('AUDITOR_ADMIN (like AUDITOR) may list / get element types', () => {
    for (const h of ['list', 'get']) {
      expect(guard.canActivate(ctx('AUDITOR_ADMIN', h))).toBe(true);
      expect(guard.canActivate(ctx('AUDITOR', h))).toBe(true);
    }
  });

  it('AUDITOR_ADMIN / AUDITOR can never create / update / delete element types; CLIENT_ADMIN can', () => {
    expect(writeHandlers.length).toBeGreaterThan(0);
    for (const h of writeHandlers) {
      for (const role of ['AUDITOR_ADMIN', 'AUDITOR', 'VENDOR_HO', 'ASM']) expect(() => guard.canActivate(ctx(role, h))).toThrow(ForbiddenException);
      expect(guard.canActivate(ctx('CLIENT_ADMIN', h))).toBe(true);
    }
  });
});
