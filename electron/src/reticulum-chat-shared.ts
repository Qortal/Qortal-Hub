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

/**
 * The error a publish answers when another Hub of this PC kept the database
 * busy all the time, so the event isn't stored: a code the window turns into
 * its own words.
 */
export const RETICULUM_CHAT_DATABASE_BUSY_ERROR = 'database_busy';

/** The same code in an error that main threw: `invoke` puts words before it. */
export function isReticulumChatDatabaseBusyError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.endsWith(RETICULUM_CHAT_DATABASE_BUSY_ERROR)
  );
}

/** How far back a peer's author streams count for DM readiness. */
export const RETICULUM_DM_E2E_READY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
