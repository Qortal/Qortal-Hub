import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubResizeObserver } from '../../test/fakeResizeObserver';
import { PlacedAsItGrows, type PopperInstance } from './PlacedAsItGrows';

const popperWith = (update = vi.fn(() => Promise.resolve({}))) => {
  const popper = createRef<PopperInstance>();
  popper.current = { update } as unknown as PopperInstance;
  return { popper, update };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PlacedAsItGrows', () => {
  it('places the card again each time what it holds changes size', () => {
    const sizes = stubResizeObserver();
    const { popper, update } = popperWith();
    render(
      <PlacedAsItGrows popper={popper}>
        <p>the information</p>
      </PlacedAsItGrows>
    );
    const box = screen.getByText('the information').parentElement as Element;

    sizes.resize(box);
    sizes.resize(box);

    expect(update).toHaveBeenCalledTimes(2);
  });

  it('places the popper the card has now, not the one it had', () => {
    const sizes = stubResizeObserver();
    const { popper } = popperWith();
    render(
      <PlacedAsItGrows popper={popper}>
        <p>the information</p>
      </PlacedAsItGrows>
    );
    // The card closed and opened again: MUI made it a new popper.
    const { update } = popperWith();
    popper.current = { update } as unknown as PopperInstance;

    sizes.resize(document.body);

    expect(update).toHaveBeenCalledTimes(1);
  });

  it('stops watching once it is gone', () => {
    const sizes = stubResizeObserver();
    const { popper, update } = popperWith();
    const { unmount } = render(
      <PlacedAsItGrows popper={popper}>
        <p>the information</p>
      </PlacedAsItGrows>
    );
    const box = screen.getByText('the information').parentElement as Element;
    expect(sizes.watching()).toBe(1);

    unmount();
    // Chromium tells an observer still watching a box that's gone: 0 by 0.
    sizes.resize(box);

    expect(sizes.watching()).toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  it('waits quietly while the card has no popper', () => {
    const sizes = stubResizeObserver();
    const popper = createRef<PopperInstance>();
    render(
      <PlacedAsItGrows popper={popper}>
        <p>the information</p>
      </PlacedAsItGrows>
    );

    expect(() => sizes.resize(document.body)).not.toThrow();
    expect(screen.getByText('the information')).toBeInTheDocument();
  });

  it('still shows what it holds where nothing can watch sizes', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const { popper, update } = popperWith();

    render(
      <PlacedAsItGrows popper={popper}>
        <p>the information</p>
      </PlacedAsItGrows>
    );

    expect(screen.getByText('the information')).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });
});
