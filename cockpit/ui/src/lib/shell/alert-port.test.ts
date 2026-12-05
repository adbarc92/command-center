import { describe, expect, it } from 'vitest';
import { defaultAlertPort, lazyNotifier, type NotificationCalls } from './alert-port';

function calls(granted: boolean, answer: string) {
  const made: string[] = [];
  const fake: NotificationCalls = {
    isPermissionGranted: async () => {
      made.push('granted?');
      return granted;
    },
    requestPermission: async () => {
      made.push('ask');
      return answer;
    },
    sendNotification: ({ title, body }) => made.push(`show ${title} / ${body}`),
  };
  return { fake, made };
}

describe('notifications', () => {
  it('ask for nothing until one is to be shown', () => {
    const { fake, made } = calls(false, 'granted');
    lazyNotifier(fake);
    expect(made).toEqual([]);
  });

  it('ask once, the first time, and show it when allowed', async () => {
    const { fake, made } = calls(false, 'granted');
    const notify = lazyNotifier(fake);
    await notify('a', 'b');
    await notify('c', 'd');
    expect(made).toEqual(['granted?', 'ask', 'show a / b', 'show c / d']);
  });

  it('do not ask where it is allowed already', async () => {
    const { fake, made } = calls(true, 'denied');
    await lazyNotifier(fake)('a', 'b');
    expect(made).toEqual(['granted?', 'show a / b']);
  });

  it('show nothing, and ask no more, once refused', async () => {
    const { fake, made } = calls(false, 'denied');
    const notify = lazyNotifier(fake);
    await notify('a', 'b');
    await notify('c', 'd');
    expect(made).toEqual(['granted?', 'ask']);
  });

  it('show nothing when asking fails', async () => {
    const { fake, made } = calls(false, 'granted');
    fake.requestPermission = () => Promise.reject(new Error('no'));
    await lazyNotifier(fake)('a', 'b');
    expect(made).toEqual(['granted?']);
  });

  it('do nothing outside the desktop app', async () => {
    const port = defaultAlertPort();
    await expect(port.notify('a', 'b')).resolves.toBeUndefined();
    expect(() => {
      port.flash();
      port.stopFlash();
      port.setTrayWaiting(2);
    }).not.toThrow();
  });
});
