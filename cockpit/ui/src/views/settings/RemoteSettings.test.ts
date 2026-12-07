import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import RemoteSettings from './RemoteSettings.svelte';
import { OFF_STATUS, type RemoteApi, type RemoteStatus } from '../../lib/remote/api';
import { settle } from '../../lib/sessions/testkit';

const ON: RemoteStatus = {
  ...OFF_STATUS,
  enabled: true,
  listening: true,
  name: 'desk.example.ts.net',
  address: '100.64.0.2',
  port: 8743,
  addresses: ['100.64.0.2'],
  devices: [{ id: 'd1', name: 'Phone <b>', pairedAt: 1, lastUsed: 2, synced: true }],
  signedIn: ['Phone <b>'],
};

function fakeApi(initial: RemoteStatus) {
  const calls: { name: string; args: unknown[] }[] = [];
  let current = initial;
  let changed: (() => void) | null = null;
  const answer = (name: string, next?: Partial<RemoteStatus>) =>
    async (...args: unknown[]) => {
      calls.push({ name, args });
      if (next) current = { ...current, ...next };
      return current;
    };
  const api: RemoteApi = {
    status: async () => current,
    turnOn: answer('turnOn', { enabled: true, listening: true, name: 'desk.example.ts.net', port: 8743 }),
    turnOff: answer('turnOff', { enabled: false, listening: false }),
    pairStart: answer('pairStart', {
      pairing: { url: 'https://desk.example.ts.net:8743/#pair=abc', qrSvg: '<svg></svg>', expiresInSeconds: 300 },
    }),
    pairCancel: answer('pairCancel', { pairing: null }),
    revoke: answer('revoke', { devices: [] }),
    onChanged: (h) => {
      changed = h;
      return () => (changed = null);
    },
  };
  return { api, calls, set: (s: RemoteStatus) => (current = s), fire: () => changed?.() };
}

describe('Settings → Remote Control', () => {
  it('is off by default and turns on only through the command, with the name, address and port', async () => {
    const fake = fakeApi({ ...OFF_STATUS, addresses: ['100.64.0.2', '192.168.1.5'] });
    render(RemoteSettings, { props: { api: fake.api } });
    await settle();
    expect(screen.getByTestId('remote-state').textContent).toMatch('Off.');
    const on = screen.getByTestId('remote-on') as HTMLButtonElement;
    expect(on.disabled).toBe(true);
    await fireEvent.input(screen.getByTestId('remote-name'), { target: { value: ' desk.example.ts.net ' } });
    expect(on.disabled).toBe(false);
    await fireEvent.click(on);
    await settle();
    expect(fake.calls).toEqual([{ name: 'turnOn', args: ['desk.example.ts.net', '100.64.0.2', 8743] }]);
    expect(screen.getByTestId('remote-state').textContent).toMatch('listening at https://desk.example.ts.net:8743');
  });

  it('shows a pairing QR code from Rust, and the paired phones as text', async () => {
    const fake = fakeApi(ON);
    render(RemoteSettings, { props: { api: fake.api } });
    await settle();
    await fireEvent.click(screen.getByTestId('remote-pair'));
    await settle();
    const img = screen.getByTestId('remote-qr') as HTMLImageElement;
    expect(img.src.startsWith('data:image/svg+xml')).toBe(true);
    expect(screen.getByTestId('remote-pairing').textContent).toMatch('#pair=abc');
    const device = screen.getByTestId('remote-device');
    expect(device.textContent).toMatch('Phone <b>');
    expect(device.querySelector('b')).toBeNull();
    expect(device.textContent).toMatch('synced: works on every device of that account');
    expect(device.textContent).toMatch('signed in');
    await fireEvent.click(screen.getByTestId('remote-revoke'));
    await settle();
    expect(fake.calls.map((c) => c.name)).toEqual(['pairStart', 'revoke']);
    expect(fake.calls[1].args).toEqual(['d1']);
    expect(screen.queryAllByTestId('remote-device')).toHaveLength(0);
  });

  it('follows changes Rust reports, such as the failure limit turning it off', async () => {
    const fake = fakeApi(ON);
    render(RemoteSettings, { props: { api: fake.api } });
    await settle();
    fake.set({ ...ON, enabled: false, listening: false, problem: 'Turned off after 50 failed attempts in an hour' });
    fake.fire();
    await settle();
    expect(screen.getByTestId('remote-state').textContent).toMatch('Off.');
    expect(screen.getByTestId('remote-problem').textContent).toMatch('50 failed attempts');
  });

  it('shows a refusal from Rust', async () => {
    const fake = fakeApi({ ...OFF_STATUS, addresses: ['100.64.0.2'] });
    fake.api.turnOn = async () => Promise.reject('the certificate is not for desk.example.ts.net');
    render(RemoteSettings, { props: { api: fake.api } });
    await settle();
    await fireEvent.input(screen.getByTestId('remote-name'), { target: { value: 'desk.example.ts.net' } });
    await fireEvent.click(screen.getByTestId('remote-on'));
    await settle();
    expect(screen.getByTestId('remote-error').textContent).toMatch('not for desk.example.ts.net');
  });
});
