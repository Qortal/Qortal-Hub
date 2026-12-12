import { describe, expect, it } from 'vitest';
import { crfBubbleSx, crfName } from './QualityPicker';

describe('the CRF slider', () => {
  it('names each CRF by its band', () => {
    const names = Array.from({ length: 14 }, (_, index) => crfName(22 + index));
    expect(names).toEqual([
      'best',
      'best',
      'best',
      'better',
      'better',
      'better',
      'good',
      'good',
      'good',
      'medium',
      'medium',
      'low',
      'low',
      'low',
    ]);
  });

  it('keeps its bubble over the slider at both ends, its arrow on the thumb', () => {
    const at = (crf: number) => {
      const sx = crfBubbleSx(crf);
      const label = sx['& .MuiSlider-valueLabel'];
      return {
        open: sx['& .MuiSlider-valueLabel.MuiSlider-valueLabelOpen'].transform,
        arrow: label['&::before'].left,
        left: label.left,
      };
    };
    // At 22 it reaches right from the thumb, at 35 left, in the middle both
    // ways; the arrow stays where the thumb is.
    expect(at(22)).toEqual({
      open: 'translate(0%, -100%) scale(1)',
      arrow: '0%',
      left: '50%',
    });
    expect(at(35)).toEqual({
      open: 'translate(-100%, -100%) scale(1)',
      arrow: '100%',
      left: '50%',
    });
    expect(at(28.5).open).toBe('translate(-50%, -100%) scale(1)');
    // Closed, it shrinks to the same point.
    expect(crfBubbleSx(35)['& .MuiSlider-valueLabel'].transform).toBe(
      'translate(-100%, -100%) scale(0)'
    );
  });
});
