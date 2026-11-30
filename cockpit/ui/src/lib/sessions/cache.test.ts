import { describe, expect, it } from 'vitest';
import { cacheLabel, lifetimeLabel } from './cache';

describe('cacheLabel', () => {
  it.each([
    [0, 'cold'],
    [-5, 'cold'],
    [1, '0:01'], // never 0:00 while time is left
    [999, '0:01'],
    [1000, '0:01'],
    [1001, '0:02'],
    [59_000, '0:59'],
    [60_000, '1:00'],
    [61_000, '1:01'],
    [252_000, '4:12'],
    [599_000, '9:59'],
    [599_001, '10m'], // from ten minutes up, whole minutes
    [600_000, '10m'],
    [659_000, '10m'],
    [660_000, '11m'],
    [2_520_000, '42m'],
    [3_600_000, '60m'],
  ])('%d ms left reads %s', (ms, label) => {
    expect(cacheLabel(ms)).toBe(label);
  });
});

describe('lifetimeLabel', () => {
  it('names the two lifetimes in use and copes with others', () => {
    expect(lifetimeLabel(300)).toBe('5 minutes');
    expect(lifetimeLabel(3600)).toBe('1 hour');
    expect(lifetimeLabel(7200)).toBe('2 hours');
    expect(lifetimeLabel(600)).toBe('10 minutes');
    expect(lifetimeLabel(45)).toBe('45 seconds');
  });
});
