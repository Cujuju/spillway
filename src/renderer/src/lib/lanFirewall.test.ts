import { describe, expect, it } from 'vitest';
import type { MobileLanFirewall } from '@shared/mobileCompanion';
import { lanFirewallSummary } from './lanFirewall';

const ALL = ['domain', 'private', 'public'] as const;
const firewall = (over: Partial<MobileLanFirewall>): MobileLanFirewall => ({
  connected: ['private'], listenerBlocked: [...ALL], discoveryBlocked: [...ALL], ...over,
});

describe('lanFirewallSummary', () => {
  it('never reports On while the firewall blocks every connected network', () => {
    const summary = lanFirewallSummary(firewall({ connected: ['private', 'public'] }), null, true);
    expect(summary.state).toBe('blocked');
    expect(summary.canAllow).toBe(true);
  });

  it('is On once the private network admits the listener, and names the networks still blocked', () => {
    const summary = lanFirewallSummary(firewall({ connected: ['private', 'public'], listenerBlocked: ['domain', 'public'], discoveryBlocked: ['domain', 'public'] }), null, true);
    expect(summary).toEqual({
      state: 'on', canAllow: false,
      help: 'iPhones on private networks connect directly. Windows Firewall blocks them on public networks.',
    });
  });

  it('offers Allow while only discovery is blocked on private networks', () => {
    const summary = lanFirewallSummary(firewall({ listenerBlocked: ['public'], discoveryBlocked: ['private', 'public'] }), null, true);
    expect(summary.state).toBe('on');
    expect(summary.canAllow).toBe(true);
    expect(summary.help).toContain('network discovery');
  });

  it('asks for a Private network when only private networks are allowed', () => {
    const summary = lanFirewallSummary(firewall({ connected: ['public'], listenerBlocked: ['domain', 'public'], discoveryBlocked: ['domain', 'public'] }), null, true);
    expect(summary.state).toBe('blocked');
    expect(summary.canAllow).toBe(false);
    expect(summary.help).toContain('Set the network to Private');
  });

  it('says nothing when the firewall admits everything', () => {
    expect(lanFirewallSummary(firewall({ listenerBlocked: [], discoveryBlocked: [] }), null, true)).toEqual({ state: 'on', help: null, canAllow: false });
  });

  it('shows Checking on Windows until the first result and stays silent elsewhere', () => {
    expect(lanFirewallSummary(null, null, true).state).toBe('checking');
    expect(lanFirewallSummary(null, null, false)).toEqual({ state: 'on', help: null, canAllow: false });
  });

  it('warns when the check failed', () => {
    const summary = lanFirewallSummary(null, 'Spillway couldn’t check Windows Firewall.', true);
    expect(summary.help).toContain('may not reach Spillway');
    expect(summary.canAllow).toBe(false);
  });
});
