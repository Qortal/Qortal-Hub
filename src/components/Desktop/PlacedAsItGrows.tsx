import {
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useRef,
} from 'react';
import type { PopperProps } from '@mui/material/Popper';

/** Popper.js's instance, as MUI's Popper hands it to `popperRef`. */
export type PopperInstance =
  NonNullable<PopperProps['popperRef']> extends Ref<infer Instance>
    ? Instance
    : never;

/**
 * Holds a card's content and places the card again whenever that content's
 * size changes. Popper.js places a card only as it opens, scrolls or the
 * window resizes, so a card whose information loads after it opened would
 * keep the place it had while it was small: beside a logo near the window's
 * bottom it runs past the edge, and under a title it's no longer centred.
 * `popper` is the ref the card gives its `slotProps.popper.popperRef`.
 */
export const PlacedAsItGrows = ({
  children,
  popper,
}: {
  children: ReactNode;
  popper: RefObject<PopperInstance | null>;
}) => {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const box = ref.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      void popper.current?.update();
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [popper]);
  return <div ref={ref}>{children}</div>;
};
