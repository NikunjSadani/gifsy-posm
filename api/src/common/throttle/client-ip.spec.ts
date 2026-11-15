import { Logger } from '@nestjs/common';
import {
  CLIENT_IP_HEADER, PROXY_SECRET_HEADER, SECRET_MISMATCH_WARN_INTERVAL_MS, configuredProxySecret, ipBucket,
  resetSecretMismatchWarningForTests, resolveClientIp,
} from './client-ip';

const SECRET = 'proxy-secret-0123456789abcdef';
const req = (headers: Record<string, string | string[] | undefined>, ip = '10.0.0.1') => ({ headers, ip });

describe('resolveClientIp', () => {
  it('correct secret + valid IP → the forwarded client IP', () => {
    expect(resolveClientIp(req({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: '203.0.113.7' }), SECRET))
      .toBe('203.0.113.7');
    expect(resolveClientIp(req({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: '2001:DB8::1' }), SECRET))
      .toBe('2001:db8::1');
  });

  it('wrong / missing secret → req.ip (a forged client-ip header is ignored)', () => {
    expect(resolveClientIp(req({ [PROXY_SECRET_HEADER]: 'nope', [CLIENT_IP_HEADER]: '203.0.113.7' }), SECRET)).toBe('10.0.0.1');
    expect(resolveClientIp(req({ [CLIENT_IP_HEADER]: '203.0.113.7' }), SECRET)).toBe('10.0.0.1');
    expect(resolveClientIp(req({ [PROXY_SECRET_HEADER]: `${SECRET}x`, [CLIENT_IP_HEADER]: '203.0.113.7' }), SECRET)).toBe('10.0.0.1');
  });

  it('no secret configured on the API → header never trusted, even when one is presented', () => {
    expect(resolveClientIp(req({ [PROXY_SECRET_HEADER]: '', [CLIENT_IP_HEADER]: '203.0.113.7' }), '')).toBe('10.0.0.1');
    expect(resolveClientIp(req({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: '203.0.113.7' }), '')).toBe('10.0.0.1');
  });

  it('correct secret but an invalid / list / oversized IP → req.ip', () => {
    for (const bad of ['not-an-ip', '1.2.3.4, 5.6.7.8', '999.1.1.1', '', '1.2.3.4:443', 'a'.repeat(60)]) {
      expect(resolveClientIp(req({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: bad }), SECRET)).toBe('10.0.0.1');
    }
  });

  it('missing req.ip and no trusted header → "unknown"', () => {
    expect(resolveClientIp({ headers: {} }, SECRET)).toBe('unknown');
  });

  it('configuredProxySecret trims a stray CR/newline', () => {
    expect(configuredProxySecret({ PROXY_SHARED_SECRET: `${SECRET}\r\n` } as NodeJS.ProcessEnv)).toBe(SECRET);
    expect(configuredProxySecret({} as NodeJS.ProcessEnv)).toBe('');
  });
});

describe('resolveClientIp — wrong-secret warning (rate-limited, never logs the secret)', () => {
  let warn: jest.SpyInstance;
  let now: jest.SpyInstance;
  let t = 1_000_000;
  beforeEach(() => {
    resetSecretMismatchWarningForTests();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    t = 1_000_000;
    now = jest.spyOn(Date, 'now').mockImplementation(() => t);
  });
  afterEach(() => {
    warn.mockRestore();
    now.mockRestore();
  });

  const wrong = (presented = 'stale-secret-value') =>
    resolveClientIp(req({ [PROXY_SECRET_HEADER]: presented, [CLIENT_IP_HEADER]: '203.0.113.7' }), SECRET);

  it('warns once when the secret header is present but wrong, then at most once per interval', () => {
    wrong();
    wrong();
    expect(warn).toHaveBeenCalledTimes(1);
    t += SECRET_MISMATCH_WARN_INTERVAL_MS - 1;
    wrong();
    expect(warn).toHaveBeenCalledTimes(1);
    t += 1;
    wrong();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('the warning never contains the presented or the configured secret', () => {
    wrong('presented-secret-XYZ');
    const text = warn.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(text).not.toContain('presented-secret-XYZ');
    expect(text).not.toContain(SECRET);
  });

  it('no warning for the correct secret, a missing header, or an unconfigured API secret', () => {
    resolveClientIp(req({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: '203.0.113.7' }), SECRET);
    resolveClientIp(req({ [CLIENT_IP_HEADER]: '203.0.113.7' }), SECRET);
    resolveClientIp(req({ [PROXY_SECRET_HEADER]: 'x', [CLIENT_IP_HEADER]: '203.0.113.7' }), '');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('ipBucket — IPv6 keyed on the /64, IPv4 unchanged', () => {
  it('IPv4 is returned unchanged', () => {
    expect(ipBucket('203.0.113.7')).toBe('203.0.113.7');
  });

  it('IPv4-mapped IPv6 is treated as the IPv4 address (dotted and hex forms)', () => {
    expect(ipBucket('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipBucket('::FFFF:203.0.113.7')).toBe('203.0.113.7');
    expect(ipBucket('::ffff:cb00:7107')).toBe('203.0.113.7');
  });

  it('every address inside one /64 maps to the same bucket; a different /64 does not', () => {
    const a = ipBucket('2001:db8:1:2:3:4:5:6');
    expect(a).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:db8:1:2::1')).toBe(a);
    expect(ipBucket('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toBe(a);
    expect(ipBucket('2001:db8:1:3::1')).not.toBe(a);
  });

  it('handles leading / trailing / middle "::" compression', () => {
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
    expect(ipBucket('fe80::')).toBe('fe80:0:0:0::/64');
    expect(ipBucket('2001:db8::1:2:3:4')).toBe('2001:db8:0:0::/64');
  });

  it('non-IP values (e.g. "unknown") pass through unchanged', () => {
    expect(ipBucket('unknown')).toBe('unknown');
    expect(ipBucket('')).toBe('');
  });
});
