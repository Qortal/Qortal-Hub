import { SvgIcon, type SxProps, type Theme } from '@mui/material';
import { keyframes } from '@mui/material/styles';
import type { BarState } from './txWindowData';

/** A timer ring with no time to go by turns, slowly. */
const turn = keyframes`
  to { transform: rotate(360deg); }
`;

/** How long the ring takes to fill the rest once the last one is done. */
const RING_FILL_MS = 450;
/** How long the colour takes from one state to the next. */
const COLOUR_CHANGE_MS = 600;

/**
 * The bar's button's icon. One drawing for every state, so it changes by
 * moving, not by swapping: on their way, a ring fills like a timer
 * (`progress`, or turning when there is no time to go by), with three dots
 * inside; done, the ring closes and a check draws in; dropped, a closed ring
 * with an exclamation mark; neutral, the check in the text's colour. The
 * colour comes from `color` in `sx` (currentColor).
 */
export function TxStateIcon({
  state,
  progress,
  sx,
}: {
  state: BarState;
  /** 0 to 1 while on their way; null when no time is known. */
  progress: number | null;
  sx?: SxProps<Theme>;
}) {
  const pending = state === 'pending';
  const filled = pending ? Math.min(1, Math.max(0, progress ?? 0.25)) : 1;
  const turning = pending && progress == null;
  const check = state === 'idle' || state === 'confirmed';
  const still = {
    transition: 'none !important',
    animation: 'none !important',
  };
  return (
    <SvgIcon
      data-progress={pending && progress != null ? progress.toFixed(3) : ''}
      data-state={state}
      data-testid="TxStateIcon"
      sx={[
        {
          transition: `color ${COLOUR_CHANGE_MS}ms ease`,
          '& .tx-arc': {
            // A tick a second moves on smoothly; the last bit, quicker.
            transition: pending
              ? 'stroke-dashoffset 1s linear'
              : `stroke-dashoffset ${RING_FILL_MS}ms ease-out`,
          },
          '& .tx-turn': {
            animation: turning ? `${turn} 1.4s linear infinite` : 'none',
            transformBox: 'view-box',
            transformOrigin: 'center',
          },
          '& .tx-dots, & .tx-bang, & .tx-track': {
            transition: 'opacity 200ms ease',
          },
          '& .tx-check': {
            // Drawn in once the ring is closed; gone at once.
            transition: check
              ? `stroke-dashoffset 350ms ease-out ${RING_FILL_MS - 150}ms`
              : 'none',
          },
          // No motion when the system or Hub's "Reduce UI Animations" asks.
          '@media (prefers-reduced-motion: reduce)': {
            ...still,
            '& *': still,
          },
          'html[data-hub-ui-animations="off"] &': {
            ...still,
            '& *': still,
          },
        },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <circle
        className="tx-track"
        cx="12"
        cy="12"
        fill="none"
        opacity={pending ? 0.28 : 0}
        r="9"
        stroke="currentColor"
        strokeWidth="2"
      />
      <g className="tx-turn">
        <circle
          className="tx-arc"
          cx="12"
          cy="12"
          fill="none"
          pathLength={100}
          r="9"
          stroke="currentColor"
          strokeDasharray="100 100"
          strokeDashoffset={100 - filled * 100}
          strokeLinecap={filled > 0.02 && filled < 1 ? 'round' : 'butt'}
          strokeWidth="2"
          transform="rotate(-90 12 12)"
        />
      </g>
      <g className="tx-dots" fill="currentColor" opacity={pending ? 1 : 0}>
        <circle cx="8" cy="12" r="1.25" />
        <circle cx="12" cy="12" r="1.25" />
        <circle cx="16" cy="12" r="1.25" />
      </g>
      <path
        className="tx-check"
        d="M7.9 12.3l2.75 2.75L16.2 9.5"
        fill="none"
        pathLength={1}
        stroke="currentColor"
        strokeDasharray="1 1"
        strokeDashoffset={check ? 0 : 1}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
      />
      <g
        className="tx-bang"
        fill="currentColor"
        opacity={state === 'failed' ? 1 : 0}
      >
        <rect height="6" rx="1" width="2" x="11" y="6.5" />
        <circle cx="12" cy="16.3" r="1.2" />
      </g>
    </SvgIcon>
  );
}
