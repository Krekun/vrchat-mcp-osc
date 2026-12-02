import { describe, expect, it } from 'vitest';

interface AvatarTabModule {
  filterCachedParameters: <T extends { name: string; writable: boolean }>(
    parameters: readonly T[],
    search: string,
    writableOnly: boolean,
  ) => T[];
}

// Root tsconfig omits JSX, so load TSX UI modules dynamically at test runtime.
const avatarTabPath: string = '../../ui/src/components/AvatarTab.tsx';
const { filterCachedParameters } = await import(avatarTabPath) as AvatarTabModule;

const sampleParameters = [
  { name: 'VRCEmote', writable: true, type: 'Int', value: 0 },
  { name: 'Viseme', writable: false, type: 'Int', value: 3 },
  { name: 'HairColor_Hue', writable: true, type: 'Float', value: 0.5 },
  { name: 'HairPhysicsActive', writable: false, type: 'Bool', value: true },
  { name: 'ToggleJacket', writable: true, type: 'Bool', value: false },
] as const;

describe('filterCachedParameters', () => {
  it('returns all parameters in order when search is empty and writableOnly is false', () => {
    const result = filterCachedParameters(sampleParameters, '', false);
    expect(result).toEqual(sampleParameters);
    expect(result).not.toBe(sampleParameters);
  });

  it('returns an empty array for empty input', () => {
    expect(filterCachedParameters([], '', false)).toEqual([]);
    expect(filterCachedParameters([], 'hair', true)).toEqual([]);
  });

  it('matches parameter names by case-insensitive substring', () => {
    expect(filterCachedParameters(sampleParameters, 'hair', false).map(p => p.name)).toEqual([
      'HairColor_Hue',
      'HairPhysicsActive',
    ]);
    expect(filterCachedParameters(sampleParameters, 'EMOTE', false).map(p => p.name)).toEqual([
      'VRCEmote',
    ]);
    expect(filterCachedParameters(sampleParameters, 'cOlOr_hUe', false).map(p => p.name)).toEqual([
      'HairColor_Hue',
    ]);
    expect(filterCachedParameters(sampleParameters, 'nonexistent', false)).toEqual([]);
  });

  it('filters to writable parameters only when writableOnly is true', () => {
    expect(filterCachedParameters(sampleParameters, '', true).map(p => p.name)).toEqual([
      'VRCEmote',
      'HairColor_Hue',
      'ToggleJacket',
    ]);
  });

  it('combines search and writableOnly filters', () => {
    expect(filterCachedParameters(sampleParameters, 'hair', true).map(p => p.name)).toEqual([
      'HairColor_Hue',
    ]);
    expect(filterCachedParameters(sampleParameters, 'viseme', true)).toEqual([]);
  });

  it('preserves extra fields on returned parameter objects and matches whitespace literally', () => {
    const items = [
      { name: 'Jacket Toggle', writable: true, extra: 1 },
      { name: 'JacketToggle', writable: true, extra: 2 },
    ];
    expect(filterCachedParameters(items, ' ', false)).toEqual([
      { name: 'Jacket Toggle', writable: true, extra: 1 },
    ]);
  });
});
