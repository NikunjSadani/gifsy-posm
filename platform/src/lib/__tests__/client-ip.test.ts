import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_IP_HEADER,
  PROXY_SECRET_HEADER,
  clientIpFromHeaders,
  clientIpFromXff,
  isIpLiteral,
  proxyIdentityHeaders,
  stripProxyIdentityHeaders,
  trustedXffHops,
} from '@/lib/client-ip';

afterEach(() => vi.unstubAllEnvs());

describe('clientIpFromXff — picks the entry Cloud Run appended (right-most), never a caller-supplied one', () => {
  it('single entry (no caller-supplied XFF) → that entry', () => {
    expect(clientIpFromXff('203.0.113.7', 1)).toBe('203.0.113.7');
  });

  it('caller-supplied entries on the left are ignored — right-most wins', () => {
    expect(clientIpFromXff('1.1.1.1, 203.0.113.7', 1)).toBe('203.0.113.7');
    expect(clientIpFromXff('10.0.0.1,8.8.8.8 ,  203.0.113.7', 1)).toBe('203.0.113.7');
  });

  it('a spoofed garbage left-most entry cannot inject anything', () => {
    expect(clientIpFromXff('evil, <script>, 198.51.100.9', 1)).toBe('198.51.100.9');
  });

  it('hops=2 (an extra trusted proxy such as an external LB appending its own IP) → second from right', () => {
    expect(clientIpFromXff('1.1.1.1, 203.0.113.7, 34.120.0.1', 2)).toBe('203.0.113.7');
  });

  it('fewer entries than trusted hops, empty, or a non-IP entry → null', () => {
    expect(clientIpFromXff('203.0.113.7', 2)).toBeNull();
    expect(clientIpFromXff('', 1)).toBeNull();
    expect(clientIpFromXff(null, 1)).toBeNull();
    expect(clientIpFromXff('1.1.1.1, not-an-ip', 1)).toBeNull();
    expect(clientIpFromXff('1.1.1.1, 999.1.1.1', 1)).toBeNull();
    expect(clientIpFromXff(' , ,', 1)).toBeNull();
  });

  it('IPv6 is accepted and lower-cased', () => {
    expect(clientIpFromXff('1.1.1.1, 2001:DB8::1', 1)).toBe('2001:db8::1');
    expect(clientIpFromXff('::ffff:203.0.113.7', 1)).toBe('::ffff:203.0.113.7');
  });

  it('CLIENT_IP_XFF_HOPS env controls the default hop count (invalid → 1)', () => {
    expect(trustedXffHops({})).toBe(1);
    expect(trustedXffHops({ CLIENT_IP_XFF_HOPS: '2' })).toBe(2);
    expect(trustedXffHops({ CLIENT_IP_XFF_HOPS: '0' })).toBe(1);
    expect(trustedXffHops({ CLIENT_IP_XFF_HOPS: 'x' })).toBe(1);
  });

  it('clientIpFromHeaders reads x-forwarded-for', () => {
    expect(clientIpFromHeaders(new Headers({ 'x-forwarded-for': '9.9.9.9, 203.0.113.8' }))).toBe('203.0.113.8');
    expect(clientIpFromHeaders(new Headers())).toBeNull();
  });
});

describe('isIpLiteral', () => {
  it.each(['1.2.3.4', '255.255.255.255', '::1', '2001:db8::1', '::ffff:1.2.3.4'])('%s is an IP', (v) => {
    expect(isIpLiteral(v)).toBe(true);
  });
  it.each(['', 'a.b.c.d', '256.1.1.1', '1.2.3', ':', '1::2::3', '1.2.3.4:443', 'x'.repeat(50)])('%s is not', (v) => {
    expect(isIpLiteral(v)).toBe(false);
  });
});

describe('proxyIdentityHeaders / stripProxyIdentityHeaders', () => {
  it('secret set + IP → both headers', () => {
    vi.stubEnv('PROXY_SHARED_SECRET', 's3cret\r\n');
    expect(proxyIdentityHeaders('203.0.113.7')).toEqual({
      [CLIENT_IP_HEADER]: '203.0.113.7',
      [PROXY_SECRET_HEADER]: 's3cret',
    });
  });

  it('no secret → nothing (fail-safe: behave exactly as before)', () => {
    vi.stubEnv('PROXY_SHARED_SECRET', '');
    expect(proxyIdentityHeaders('203.0.113.7')).toEqual({});
  });

  it('no IP → nothing', () => {
    vi.stubEnv('PROXY_SHARED_SECRET', 's3cret');
    expect(proxyIdentityHeaders(null)).toEqual({});
  });

  it('strip removes client-supplied copies', () => {
    const h = new Headers({ [CLIENT_IP_HEADER]: '6.6.6.6', [PROXY_SECRET_HEADER]: 'guess', accept: 'x' });
    stripProxyIdentityHeaders(h);
    expect(h.get(CLIENT_IP_HEADER)).toBeNull();
    expect(h.get(PROXY_SECRET_HEADER)).toBeNull();
    expect(h.get('accept')).toBe('x');
  });
});
