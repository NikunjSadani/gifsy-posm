import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateVendorDto } from './create-vendor.dto';
import { UpdateVendorDto } from './update-vendor.dto';

describe('Vendor DTOs trim code + name', () => {
  it('create: trims surrounding spaces', async () => {
    const dto = plainToInstance(CreateVendorDto, { code: '  VEN-01 ', name: '  Apex Displays  ' });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.code).toBe('VEN-01');
    expect(dto.name).toBe('Apex Displays');
  });

  it('create: rejects a whitespace-only name or code', async () => {
    const errs = await validate(plainToInstance(CreateVendorDto, { code: '   ', name: ' \t ' }));
    expect(errs.map((e) => e.property).sort()).toEqual(['code', 'name']);
  });

  it('update: trims, rejects whitespace-only, and still allows omitting fields', async () => {
    const ok = plainToInstance(UpdateVendorDto, { name: ' Shree Signs ' });
    expect(await validate(ok)).toHaveLength(0);
    expect(ok.name).toBe('Shree Signs');

    const bad = await validate(plainToInstance(UpdateVendorDto, { name: '   ' }));
    expect(bad.map((e) => e.property)).toEqual(['name']);

    expect(await validate(plainToInstance(UpdateVendorDto, { isActive: false }))).toHaveLength(0);
  });

  it('non-string values still fail IsString (trim leaves them untouched)', async () => {
    const errs = await validate(plainToInstance(CreateVendorDto, { code: 5, name: 'X' }));
    expect(errs.map((e) => e.property)).toEqual(['code']);
  });
});
