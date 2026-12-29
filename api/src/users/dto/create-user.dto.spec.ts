// AUDITOR_ADMIN (multi-auditor plan §5): a CLIENT_ADMIN / GIFSY_ADMIN can provision an Auditor
// Admin on screen (CreateUserDto / UpdateUserDto) and by bulk upload (which validates against the
// same MANAGED_ROLES list). GIFSY_ADMIN stays non-provisionable.
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateUserDto, MANAGED_ROLES } from './create-user.dto';
import { UpdateUserDto } from './update-user.dto';

const base = { email: 'lead@agency.in', name: 'Agency Lead' };
const roleErrors = async (cls: new () => object, o: object) =>
  (await validate(plainToInstance(cls, o))).filter((e) => e.property === 'role');

describe('Managed roles — AUDITOR_ADMIN', () => {
  it('MANAGED_ROLES (shared by create, update and bulk upload) includes AUDITOR_ADMIN but never GIFSY_ADMIN', () => {
    expect(MANAGED_ROLES).toContain('AUDITOR_ADMIN');
    expect(MANAGED_ROLES).not.toContain('GIFSY_ADMIN' as never);
  });

  it('CreateUserDto accepts AUDITOR_ADMIN and still rejects GIFSY_ADMIN / unknown roles', async () => {
    expect(await roleErrors(CreateUserDto, { ...base, role: 'AUDITOR_ADMIN' })).toHaveLength(0);
    expect(await roleErrors(CreateUserDto, { ...base, role: 'GIFSY_ADMIN' })).toHaveLength(1);
    expect(await roleErrors(CreateUserDto, { ...base, role: 'WIZARD' })).toHaveLength(1);
  });

  it('requirePasswordChange (decision 7): optional boolean on both DTOs; a non-boolean is refused', async () => {
    const errs = async (cls: new () => object, o: object) =>
      (await validate(plainToInstance(cls, o))).filter((e) => e.property === 'requirePasswordChange');
    const create = { ...base, role: 'ASM' };
    for (const v of [true, false, undefined]) {
      expect(await errs(CreateUserDto, { ...create, requirePasswordChange: v })).toHaveLength(0);
      expect(await errs(UpdateUserDto, { requirePasswordChange: v })).toHaveLength(0);
    }
    for (const v of ['no', 'false', 0, 1, null]) {
      // null is treated as "absent" by @IsOptional; strings / numbers are refused.
      const expected = v === null ? 0 : 1;
      expect(await errs(CreateUserDto, { ...create, requirePasswordChange: v })).toHaveLength(expected);
      expect(await errs(UpdateUserDto, { requirePasswordChange: v })).toHaveLength(expected);
    }
  });

  it('UpdateUserDto accepts a role change to AUDITOR_ADMIN', async () => {
    expect(await roleErrors(UpdateUserDto, { role: 'AUDITOR_ADMIN' })).toHaveLength(0);
    expect(await roleErrors(UpdateUserDto, { role: 'GIFSY_ADMIN' })).toHaveLength(1);
  });
});
