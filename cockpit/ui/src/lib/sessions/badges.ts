// The mark an operator gives a launch profile, so that sessions of different tools can be told
// apart at a glance. The default profile wears none unless given one: a mark then means "another".

import type { LaunchProfile } from './types';

export type BadgeShape = 'outline' | 'filled' | 'notched' | 'rounded';
export const BADGE_SHAPES: readonly { id: BadgeShape; label: string }[] = [
  { id: 'outline', label: 'Outlined' },
  { id: 'filled', label: 'Filled' },
  { id: 'notched', label: 'Notched' },
  { id: 'rounded', label: 'Rounded' },
];
export const BADGE_MAX = 2;

export interface Badge {
  text: string;
  shape: BadgeShape;
}

/** At most two characters, all of which can be seen. */
export function badgeText(text: string): string {
  return Array.from(text.replace(/[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, '')).slice(0, BADGE_MAX).join('');
}

/** The badge saved with a profile, or null when it has none. */
export function savedBadge(profile: Pick<LaunchProfile, 'badge'> | null): Badge | null {
  const saved: unknown = profile?.badge;
  if (typeof saved !== 'object' || saved === null) return null;
  const { text, shape } = saved as Record<string, unknown>;
  const shown = typeof text === 'string' ? badgeText(text) : '';
  if (!shown) return null;
  return { text: shown, shape: BADGE_SHAPES.find((s) => s.id === shape)?.id ?? 'outline' };
}

/** The letters a profile gets by itself: the start of two words, or of one. */
export function initials(label: string): string {
  const words = label.split(/[\s_-]+/).filter(Boolean);
  const letters = words.length > 1 ? words.slice(0, 2).map((w) => Array.from(w)[0]) : Array.from(words[0] ?? '');
  return badgeText(letters.join('').toUpperCase()) || '?';
}

/** What sessions started with this profile show. */
export function badgeFor(profile: LaunchProfile | null, defaultProfileId: string): Badge | null {
  if (!profile) return null;
  const saved = savedBadge(profile);
  if (saved || profile.id === defaultProfileId) return saved;
  return { text: initials(profile.label), shape: 'outline' };
}
