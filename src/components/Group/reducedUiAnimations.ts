/**
 * What the Reduce UI Animations switch in the account settings adds to the
 * page while it is on (HomeProfileCard keeps it in the
 * `hub-ui-animations-style` element and marks the document with
 * `data-hub-ui-animations="off"`).
 *
 * Every animation and transition finishes at once. A looping animation also
 * runs a single round: looped every millisecond, each frame would land at a
 * random point of it, and Qortino's eyes, the status pulse and every other
 * loop on screen would flicker. After its round an element shows its own
 * style again, or the last frame where its animation keeps it.
 *
 * An indeterminate loading bar (MUI's LinearProgress) is the one thing that
 * needs more: its moving part has no width of its own, only its animation
 * places it, so it would leave an empty track. It rests as a still segment in
 * the middle of the track instead.
 */
export const REDUCED_UI_ANIMATIONS_CSS = `
  html[data-hub-ui-animations="off"] *,
  html[data-hub-ui-animations="off"] *::before,
  html[data-hub-ui-animations="off"] *::after {
    animation-duration: 0.001s !important;
    animation-delay: 0s !important;
    animation-iteration-count: 1 !important;
    scroll-behavior: auto !important;
    transition-duration: 0.001s !important;
    transition-delay: 0s !important;
  }

  html[data-hub-ui-animations="off"] .MuiLinearProgress-bar1Indeterminate {
    left: 30%;
    right: 30%;
  }
`;
