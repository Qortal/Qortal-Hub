/**
 * Reticulum chat constants that main and Hub's window both use. This file
 * imports nothing, so the renderer can take them without main's code.
 */

/**
 * The largest event payload main takes, stores or relays, in UTF-8 bytes; for
 * a sealed DM, envelope included.
 */
export const RETICULUM_CHAT_RELAY_EVENT_MAX_BYTES = 32 * 1024;

/** publishDirectEvent's error for a plain event in a conversation that encrypts. */
export const RETICULUM_DM_E2E_REQUIRED_ERROR = 'e2e_required';

/** How far back a peer's author streams count for DM readiness. */
export const RETICULUM_DM_E2E_READY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
