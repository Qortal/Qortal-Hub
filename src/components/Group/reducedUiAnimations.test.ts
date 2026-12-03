import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REDUCED_UI_ANIMATIONS_CSS } from './reducedUiAnimations';

const SWITCHED_OFF = 'html[data-hub-ui-animations="off"]';

describe('Reduce UI Animations CSS', () => {
  let style: HTMLStyleElement;

  beforeEach(() => {
    style = document.createElement('style');
    style.textContent = REDUCED_UI_ANIMATIONS_CSS;
    document.head.appendChild(style);
  });

  afterEach(() => {
    style.remove();
  });

  const rules = () => {
    const parsed = Array.from(style.sheet?.cssRules ?? []) as CSSStyleRule[];
    expect(parsed).toHaveLength(2);
    return parsed;
  };
  const selectorsOf = (rule: CSSStyleRule) =>
    rule.selectorText.split(',').map((part) => part.trim());

  it('covers every element and its ::before and ::after, only while the switch is on', () => {
    expect(selectorsOf(rules()[0])).toEqual([
      `${SWITCHED_OFF} *`,
      `${SWITCHED_OFF} *::before`,
      `${SWITCHED_OFF} *::after`,
    ]);
  });

  it('runs a looping animation once instead of every millisecond', () => {
    const declarations = rules()[0].style;

    expect(declarations.getPropertyValue('animation-iteration-count')).toBe(
      '1'
    );
    expect(declarations.getPropertyPriority('animation-iteration-count')).toBe(
      'important'
    );
  });

  it('still finishes animations and transitions at once', () => {
    const declarations = rules()[0].style;

    for (const [property, value] of [
      ['animation-duration', '0.001s'],
      ['animation-delay', '0s'],
      ['transition-duration', '0.001s'],
      ['transition-delay', '0s'],
      ['scroll-behavior', 'auto'],
    ]) {
      expect(declarations.getPropertyValue(property)).toBe(value);
      expect(declarations.getPropertyPriority(property)).toBe('important');
    }
  });

  it('leaves a loading bar with no progress value a still segment, not an empty track', () => {
    const bar = rules()[1];

    expect(selectorsOf(bar)).toEqual([
      `${SWITCHED_OFF} .MuiLinearProgress-bar1Indeterminate`,
    ]);
    expect(bar.style.getPropertyValue('left')).toBe('30%');
    expect(bar.style.getPropertyValue('right')).toBe('30%');
  });
});
