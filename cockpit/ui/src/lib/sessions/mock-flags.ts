// What the address of a plain browser asks of the mock backend. Nothing in the desktop app sets these.

export interface MockFlags {
  /** `?mock`: the cast's launch profiles. */
  profiles: boolean;
  /** `?mock=big`: also 250 folders and 5,000 sessions. */
  big: boolean;
}

export function mockFlags(search: string = typeof location === 'undefined' ? '' : location.search): MockFlags {
  const flag = new URLSearchParams(search).get('mock');
  return { profiles: flag !== null, big: flag === 'big' };
}
