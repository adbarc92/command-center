import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { OFF_STATUS, type RemoteApi, type RemoteStatus } from '../../lib/remote/api';
import RemoteSettings from './RemoteSettings.svelte';

function fakeApi(initial: Partial<RemoteStatus> = {}): RemoteApi {
  let state: RemoteStatus = {
    ...OFF_STATUS,
    addresses: ['100.70.1.5'],
    ...initial,
  };
  return {
    status: vi.fn(async () => state),
    turnOn: vi.fn(async (name, address, port) => {
      state = { ...state, enabled: true, listening: true, name, address, port };
      return state;
    }),
    turnOff: vi.fn(async () => {
      state = { ...state, enabled: false, listening: false, pairing: null };
      return state;
    }),
    pairStart: vi.fn(async () => {
      state = {
        ...state,
        pairing: {
          url: 'https://desk.ts.net:8743/#pair=abc123',
          qrSvg: '<svg></svg>',
          expiresInSeconds: 300,
        },
      };
      return state;
    }),
    pairCancel: vi.fn(async () => {
      state = { ...state, pairing: null };
      return state;
    }),
    revoke: vi.fn(async (id) => {
      state = { ...state, devices: state.devices.filter((d) => d.id !== id) };
      return state;
    }),
    setPushProjectNames: vi.fn(async (enabled) => {
      state = { ...state, pushProjectNames: enabled };
      return state;
    }),
    publishSessions: vi.fn(async () => undefined),
    onChanged: vi.fn(() => () => {}),
    onAction: vi.fn(() => () => {}),
  };
}

describe('RemoteSettings', () => {
  it('renders off by default and turns on with chosen host, address, and port', async () => {
    const api = fakeApi();
    render(RemoteSettings, { api });
    expect((await screen.findByTestId('remote-state')).textContent).toContain('Off.');

    await fireEvent.input(screen.getByTestId('remote-name'), { target: { value: 'desk.ts.net' } });
    await fireEvent.click(screen.getByTestId('remote-on'));
    expect(api.turnOn).toHaveBeenCalledWith('desk.ts.net', '100.70.1.5', 8743);
    expect((await screen.findByTestId('remote-state')).textContent).toContain('https://desk.ts.net:8743');
  });

  it('shows QR pairing, synced passkey warning, and push project-name toggle', async () => {
    const api = fakeApi({
      enabled: true,
      listening: true,
      name: 'desk.ts.net',
      address: '100.70.1.5',
      port: 8743,
      signedIn: ['My iPhone'],
      devices: [
        { id: 'd1', name: 'My iPhone', pairedAt: 1700000000, lastUsed: 1700000100, synced: true },
      ],
    });
    render(RemoteSettings, { api });
    expect((await screen.findByTestId('remote-device')).textContent).toContain('synced: works on every device of that account');

    await fireEvent.click(screen.getByTestId('remote-pair'));
    expect(await screen.findByTestId('remote-qr')).toBeTruthy();

    await fireEvent.click(screen.getByTestId('remote-push-projects'));
    expect(api.setPushProjectNames).toHaveBeenCalledWith(true);
  });
});
