/**
 * The error code of a group key file that holds no copy of its key for this
 * account: the account isn't in the key file. Code that reacts to it compares
 * this code, never the error's text, which is in the user's language.
 */
export const NOT_IN_KEY_FILE = 'not_in_key_file';

export type NotInKeyFileError = Error & { code: typeof NOT_IN_KEY_FILE };

export const notInKeyFileError = (message: string): NotInKeyFileError => {
  const error = new Error(message) as NotInKeyFileError;
  error.code = NOT_IN_KEY_FILE;
  return error;
};

/**
 * Whether an error (an Error, or the `{ error, message, code }` object a
 * background answer is turned into) says the account isn't in the key file.
 */
export const isNotInKeyFileError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === NOT_IN_KEY_FILE;

/** The error's code when it has one, for passing it on to another layer. */
export const errorCode = (error: unknown): string | undefined => {
  const code =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
};
