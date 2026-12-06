import { describe, it, expect } from 'vitest';
import { closing } from '../src/probe/lib.js';
import { laterVerdict } from '../src/probe/cases/p12-priority.js';

describe('closing', () => {
  const session = () => {
    const s = { closed: 0, pumped: false, close: () => void s.closed++, pump: Promise.resolve().then(() => void (s.pumped = true)) };
    return s;
  };

  it('closes the session and waits for its pump after the steps', async () => {
    const s = session();
    expect(await closing(s, async () => 7)).toBe(7);
    expect(s.closed).toBe(1);
    expect(s.pumped).toBe(true);
  });

  it('closes the session and waits for its pump when a step throws, then rethrows', async () => {
    const s = session();
    await expect(
      closing(s, async () => {
        throw new Error('waitFor timeout');
      }),
    ).rejects.toThrow('waitFor timeout');
    expect(s.closed).toBe(1);
    expect(s.pumped).toBe(true);
  });
});

describe("p12 'later' verdict", () => {
  it('confirms when the running turn wrote its reply, then the message ran as its own turn', () => {
    expect(laterVerdict(false, 'done', 2)).toMatch(/^CONFIRMED/);
  });

  it('does not confirm when the running turn ended without its own reply', () => {
    expect(laterVerdict(false, '', 2)).toMatch(/^NOT as documented.*first reply ""/);
    expect(laterVerdict(false, 'MARKLATER', 2)).toMatch(/^NOT as documented/);
  });

  it('does not confirm when the message was read in the same turn, or ran no turn of its own', () => {
    expect(laterVerdict(true, 'done', 2)).toMatch(/^NOT as documented/);
    expect(laterVerdict(false, 'done', 1)).toMatch(/^NOT as documented/);
  });
});
