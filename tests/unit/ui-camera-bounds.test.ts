import { describe, expect, it } from 'vitest';

interface CameraTabModule {
  cameraSliders: ReadonlyArray<readonly [string, string, number, number, number]>;
  resolveCameraSliderBounds: (
    range: unknown[] | null | undefined,
    fallbackMin: number,
    fallbackMax: number,
    fallbackStep: number,
  ) => { min: number; max: number; step: number };
}

// Root tsconfig omits JSX, so load the TSX UI module dynamically at test runtime.
const cameraTabPath: string = '../../ui/src/components/CameraTab.tsx';
const { cameraSliders, resolveCameraSliderBounds } = await import(cameraTabPath) as CameraTabModule;

describe('camera slider defaults and OSCQuery RANGE bounds', () => {
  it('defines VRChat physical default ranges for all six camera sliders', () => {
    expect(cameraSliders.map(([name, , min, max, step]) => ({ name, min, max, step }))).toEqual([
      { name: 'Zoom', min: 20, max: 150, step: 0.5 },
      { name: 'Exposure', min: -10, max: 4, step: 0.1 },
      { name: 'FocalDistance', min: 0, max: 10, step: 0.1 },
      { name: 'Aperture', min: 1.4, max: 32, step: 0.1 },
      { name: 'Saturation', min: 0, max: 100, step: 1 },
      { name: 'FlySpeed', min: 0.1, max: 15, step: 0.1 },
    ]);
  });

  it('uses fallback bounds when RANGE is absent or empty', () => {
    for (const [, , min, max, step] of cameraSliders) {
      expect(resolveCameraSliderBounds(undefined, min, max, step)).toEqual({ min, max, step });
      expect(resolveCameraSliderBounds(null, min, max, step)).toEqual({ min, max, step });
      expect(resolveCameraSliderBounds([], min, max, step)).toEqual({ min, max, step });
    }
  });

  it('overrides bounds from valid OSCQuery RANGE and preserves fallback step when bounds match', () => {
    expect(resolveCameraSliderBounds([{ MIN: 20, MAX: 150 }], 20, 150, 0.5)).toEqual({ min: 20, max: 150, step: 0.5 });
    expect(resolveCameraSliderBounds([{ MIN: 10, MAX: 210 }], 20, 150, 0.5)).toEqual({ min: 10, max: 210, step: 1 });
    expect(resolveCameraSliderBounds([{ MIN: 0, MAX: 1 }], 20, 150, 0.5)).toEqual({ min: 0, max: 1, step: 0.005 });
    expect(resolveCameraSliderBounds([{ MIN: -5, MAX: 5 }], -10, 4, 0.1)).toEqual({ min: -5, max: 5, step: 0.05 });
    expect(resolveCameraSliderBounds([{ MIN: 0, MAX: 3 }], 0, 10, 0.1)).toEqual({ min: 0, max: 3, step: 0.015 });
  });

  it('falls back when OSCQuery RANGE is malformed or invalid', () => {
    const invalidRanges: unknown[][] = [
      [{ MIN: 10, MAX: 10 }],
      [{ MIN: 20, MAX: 10 }],
      [{ MIN: Number.NaN, MAX: 10 }],
      [{ MIN: 0, MAX: Number.POSITIVE_INFINITY }],
      [{ MIN: Number.NEGATIVE_INFINITY, MAX: 10 }],
      [{ MIN: 0 }],
      [{ MAX: 10 }],
      [{}],
      [{ MIN: '20', MAX: '150' }],
      [null],
      [42],
      ['invalid'],
      [[20, 150]],
    ];
    for (const range of invalidRanges) {
      expect(resolveCameraSliderBounds(range, 20, 150, 0.5)).toEqual({ min: 20, max: 150, step: 0.5 });
    }
  });
});
