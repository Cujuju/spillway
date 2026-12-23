import { execFile } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  allowLanFirewall, allowLanFirewallScript, lanFirewallVerdict, lanFirewallWatch, MDNS_PORT, readLanFirewall,
  type FirewallRule, type FirewallSnapshot,
} from './windowsFirewall';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const PROGRAM = 'C:\\Spillway\\spillway-tailcat.exe';
const PORT = 47330;
const TARGET = { program: PROGRAM, port: PORT, discoveryProgram: PROGRAM };
const DOMAIN = 1;
const PRIVATE = 2;
const PUBLIC = 4;
const TCP = 6;
const UDP = 17;
const ANY = 256;
const ALLOW = 1;
const BLOCK = 0;
const ALL_PROFILES = ['domain', 'private', 'public'];
const OTHERS = ['domain', 'public'];

const privateAllow: FirewallRule = {
  action: ALLOW, profiles: PRIVATE, protocol: TCP, localPorts: String(PORT),
  localAddresses: '*', remoteAddresses: 'LocalSubnet', interfaces: '', interfaceTypes: 'All', application: PROGRAM.toUpperCase(),
};

function snapshot(...rules: FirewallRule[]): FirewallSnapshot {
  return {
    localPolicyModifyState: 0,
    currentProfiles: PUBLIC | PRIVATE,
    profiles: [DOMAIN, PRIVATE, PUBLIC].map((bit) => ({ bit, enabled: true, blockAll: false, defaultInboundAllow: false })),
    rules,
  };
}

const verdict = (policy: FirewallSnapshot) => lanFirewallVerdict(policy, TARGET);

describe('LAN firewall verdict', () => {
  it('lists connected profiles and evaluates all profiles even without rules', () => {
    expect(verdict(snapshot())).toEqual({
      connected: ['private', 'public'], listenerBlocked: ALL_PROFILES, discoveryBlocked: ALL_PROFILES,
    });
  });

  it('allows only the private listener for a matching program, port and subnet', () => {
    expect(verdict(snapshot(privateAllow))).toMatchObject({ listenerBlocked: OTHERS, discoveryBlocked: ALL_PROFILES });
  });

  it('evaluates multicast discovery separately', () => {
    const discovery = { ...privateAllow, protocol: UDP, localPorts: String(MDNS_PORT), interfaceTypes: 'Lan,Wireless' };
    expect(verdict(snapshot(discovery))).toMatchObject({ listenerBlocked: ALL_PROFILES, discoveryBlocked: OTHERS });
  });

  it('gives a matching block precedence over an allow', () => {
    const block = { ...privateAllow, action: BLOCK, application: '', remoteAddresses: '*' };
    expect(verdict(snapshot(privateAllow, block)).listenerBlocked).toEqual(ALL_PROFILES);
  });

  it('allows a disabled profile and respects block-all even with an allow rule', () => {
    const policy = snapshot(privateAllow);
    policy.profiles.find((p) => p.bit === DOMAIN)!.enabled = false;
    policy.profiles.find((p) => p.bit === PRIVATE)!.blockAll = true;
    expect(verdict(policy).listenerBlocked).toEqual(['private', 'public']);
  });

  it('matches inclusive ranges, wildcard ports and any protocol', () => {
    const range = { ...privateAllow, localPorts: `RPC,${PORT - 1}-${PORT}` };
    expect(verdict(snapshot(range)).listenerBlocked).toEqual(OTHERS);
    const any = { ...privateAllow, protocol: ANY, localPorts: '*' };
    expect(verdict(snapshot(any))).toMatchObject({ listenerBlocked: OTHERS, discoveryBlocked: OTHERS });
  });

  it('ignores rules for another program or a specific remote address', () => {
    const other = { ...privateAllow, application: 'C:\\Other\\spillway-tailcat.exe' };
    const specific = { ...privateAllow, remoteAddresses: '192.0.2.1' };
    expect(verdict(snapshot(other, specific)).listenerBlocked).toEqual(ALL_PROFILES);
  });

  it('ignores broad allows restricted to a local address or interface', () => {
    const any = { ...privateAllow, application: '', protocol: ANY, localPorts: '*', remoteAddresses: '*' };
    const address = { ...any, localAddresses: '192.0.2.1/255.255.255.255' };
    const adapter = { ...any, interfaces: 'Ethernet' };
    expect(verdict(snapshot(address, adapter)).listenerBlocked).toEqual(ALL_PROFILES);
  });
});

it('skips checks outside Windows and refuses to change the firewall there', async () => {
  await expect(readLanFirewall(TARGET, 'darwin')).resolves.toBeNull();
  await expect(readLanFirewall(TARGET, 'linux')).resolves.toBeNull();
  await expect(allowLanFirewall(TARGET, 'linux')).rejects.toThrow('Only Windows needs a firewall rule.');
});

it('reports the private listener as blocked when Windows blocks all inbound traffic', async () => {
  const MODIFY_STATE_INBOUND_BLOCKED = 2;
  const policy = snapshot(privateAllow);
  policy.localPolicyModifyState = MODIFY_STATE_INBOUND_BLOCKED;
  policy.profiles.find((p) => p.bit === PRIVATE)!.blockAll = true;
  vi.mocked(execFile).mockImplementationOnce(vi.fn((_file, _args, _options, callback) =>
    callback(null, { stdout: JSON.stringify(policy) })));
  await expect(readLanFirewall(TARGET, 'win32')).resolves.toMatchObject({
    listenerBlocked: expect.arrayContaining(['private']),
  });
});

it('keeps the snapshot command out of check errors', async () => {
  const cause = new Error('Command failed: powershell.exe -Command ...');
  vi.mocked(execFile).mockImplementationOnce(() => { throw cause; });
  await expect(readLanFirewall(TARGET, 'win32')).rejects.toMatchObject({
    message: "Spillway couldn't check Windows Firewall.", cause,
  });
});

it('reports trimmed stderr without the elevation launcher', async () => {
  const cause = Object.assign(new Error('Command failed: powershell.exe ...'), { stderr: ' Access denied\r\n' });
  vi.mocked(execFile).mockImplementationOnce(() => { throw cause; });
  await expect(allowLanFirewall(TARGET, 'win32')).rejects.toMatchObject({
    message: "Couldn't add the Windows Firewall rules: Access denied.", cause,
  });
});

it('quotes the program and scopes both allow rules to the private local subnet', () => {
  const program = "C:\\Sam's PC\\spillway-tailcat.exe";
  const script = allowLanFirewallScript({ program, port: PORT, discoveryProgram: program });
  expect(script.match(/-Program 'C:\\Sam''s PC\\spillway-tailcat\.exe'/g)).toHaveLength(2);
  expect(script).toContain(`-Protocol TCP -LocalPort '${PORT}' -Profile Private -RemoteAddress LocalSubnet`);
  expect(script).toContain(`-Protocol UDP -LocalPort '${MDNS_PORT}' -Profile Private -RemoteAddress LocalSubnet`);
});

describe('a listener outside the discovery program', () => {
  const APP = 'C:\\Spillway\\Spillway.exe';
  const target = { program: APP, port: 47332, discoveryProgram: PROGRAM };

  it('judges each program by its own rules', () => {
    const discovery = { ...privateAllow, protocol: UDP, localPorts: String(MDNS_PORT) };
    const listener = { ...privateAllow, localPorts: '47332', application: APP };
    expect(lanFirewallVerdict(snapshot(discovery), target)).toMatchObject({ listenerBlocked: ALL_PROFILES, discoveryBlocked: OTHERS });
    expect(lanFirewallVerdict(snapshot(listener), target)).toMatchObject({ listenerBlocked: OTHERS, discoveryBlocked: ALL_PROFILES });
  });

  it('leaves the iPhone listener rule of the discovery program in place', () => {
    const names = (verb: string, script: string) => [...script.matchAll(new RegExp(`${verb}-NetFirewallRule -Name '([^']+)'`, 'g'))].map((match) => match[1]);
    const phone = names('New', allowLanFirewallScript(TARGET));
    const web = allowLanFirewallScript(target);
    expect(names('Remove', web)).toEqual(names('New', web));
    expect(names('Remove', web)).not.toContain(phone[0]);
    expect(names('Remove', web)).toContain(phone[1]);
  });
});

describe('LAN firewall watch', () => {
  const RECHECK_MS = 30_000;
  const result = verdict(snapshot());

  it('refreshes in the background only once the last read is old enough', async () => {
    let now = 0;
    const read = vi.fn(async () => result);
    const watch = lanFirewallWatch(read, RECHECK_MS, () => now);
    expect(watch.current()).toEqual({ firewall: null, error: null });
    await watch.refresh();
    now = RECHECK_MS - 1;
    expect(watch.current().firewall).toEqual(result);
    expect(read).toHaveBeenCalledTimes(1);
    now = RECHECK_MS;
    expect(watch.current().firewall).toEqual(result);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('waits for an in-flight read and replaces a stale verdict on failure', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failure = new Error('Policy unavailable');
      const read = vi.fn().mockResolvedValueOnce(result).mockRejectedValueOnce(failure);
      const watch = lanFirewallWatch(read, RECHECK_MS, () => 0);
      watch.current();
      await watch.refresh();
      expect(watch.current()).toEqual({ firewall: result, error: null });
      await watch.refresh();
      expect(watch.current()).toEqual({ firewall: null, error: failure.message });
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
