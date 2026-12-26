export type RuntimeFaultSource = 'error' | 'promise' | 'page';

/** What Hub keeps of an error: only what may be copied and shared. */
export type RuntimeFault = {
  source: RuntimeFaultSource;
  /** Kind and message; the same error again has the same title. */
  title: string;
  /** Its place in the code: one line per call, files without their folders. */
  place: string[];
};

const MAX_MESSAGE_LENGTH = 300;
const MAX_PLACE_LINES = 20;

/** Chromium reports this when resize work spans the same frame; not an app fault. */
const RESIZE_OBSERVER_LOOP_MESSAGE =
  /ResizeObserver loop completed with undelivered notifications/i;

const fieldOf = (value: unknown, field: string): unknown =>
  value && typeof value === 'object'
    ? (value as Record<string, unknown>)[field]
    : undefined;

const messageOf = (value: unknown): string => {
  const message = typeof value === 'string' ? value : fieldOf(value, 'message');
  return typeof message === 'string' ? message.trim() : '';
};

export const isIgnorableRuntimeFault = (value: unknown): boolean => {
  const message = messageOf(value);
  return (
    RESIZE_OBSERVER_LOOP_MESSAGE.test(message) ||
    (fieldOf(value, 'error') === 'timeout' &&
      /^Request timed out after \d+ ms\b/i.test(message))
  );
};

/**
 * An error's message without what it may hold of a person: quoted texts, links,
 * paths, network and account addresses and keys. A name that isn't quoted can't
 * be told from other words. The names of code that an engine's own messages
 * quote stay.
 */
const withoutPrivateParts = (message: string): string => {
  const text = message
    .replace(/\s+/g, ' ')
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`)]+/gi, (link) =>
      /^https:\/\/react\.dev\/errors\/\d+/.test(link)
        ? link.split('?')[0]
        : '<link>'
    )
    // Up to the last quote: the quoted text may have quotes of its own. Hub's
    // languages quote in different ways.
    .replace(/["“”„`«「『‘].*["“”`»」』’]/g, '"…"')
    .replace(
      /(\b[a-z]+ )?(?<!\w)'(.*?)'(?!\w)/gi,
      (whole, before: string | undefined, quoted: string) =>
        /^(reading|setting|execute|on) $/.test(before ?? '') &&
        /^[A-Za-z_$][\w$]*$/.test(quoted)
          ? whole
          : `${before ?? ''}'…'`
    )
    // Folders may have spaces in their names.
    .replace(
      /(?<![\w</]|:(?=\/\/))(?:[a-z]:)?(?:[\\/][^\\/:"'()]*)*[\\/][^\s\\/:"'()]+/gi,
      '<path>'
    )
    .replace(
      /\b(ENOTFOUND|EAI_AGAIN|ECONN[A-Z]+|ETIMEDOUT|E[A-Z]+UNREACH) \S+/g,
      '$1 <address>'
    )
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<address>')
    .replace(/(?<![\w.-])[a-z0-9][\w.-]*:\d{2,5}\b/gi, '<address>')
    .replace(/\bQ[1-9A-HJ-NP-Za-km-z]{33}\b/g, '<address>')
    .replace(/[\w+/=-]{20,}/g, (word) =>
      /\d/.test(word) || word.length >= 40 ? '<…>' : word
    );
  return text.length > MAX_MESSAGE_LENGTH
    ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…`
    : text;
};

const CODE_FILE =
  '([\\w.$-]+\\.(?:[cm]?[jt]s|[jt]sx|html))(?:\\?[^:\\s)]*)?:(\\d+):(\\d+)';
const CALL = new RegExp(
  `^\\s*at (?:([\\w$.<>\\[\\] ]+) )?\\(?(?:[^()]*[\\\\/])?${CODE_FILE}\\)?$`
);

/** The calls of a stack; every other line of it is left out. */
const placeOf = (stack: unknown): string[] =>
  typeof stack === 'string'
    ? stack
        .split('\n')
        .flatMap((line) => {
          const call = CALL.exec(line);
          if (!call) return [];
          const [, name, file, row, column] = call;
          return [`at ${name ? `${name} ` : ''}${file}:${row}:${column}`];
        })
        .slice(0, MAX_PLACE_LINES)
    : [];

export const describeRuntimeFault = (
  value: unknown,
  source: RuntimeFaultSource,
  stack: unknown = fieldOf(value, 'stack')
): RuntimeFault => {
  const name = fieldOf(value, 'name');
  const code = fieldOf(value, 'code') ?? fieldOf(value, 'error');
  const message = messageOf(value) || (typeof code === 'string' ? code : '');
  const kind =
    typeof name === 'string' && /^[A-Z]\w{0,60}$/.test(name) ? name : 'Error';
  return {
    source,
    title: `${kind}: ${withoutPrivateParts(message) || 'no message'}`,
    place: placeOf(stack),
  };
};

/** The text of Copy details, in English: it's for the developers. */
export const runtimeFaultReport = (
  faults: RuntimeFault[],
  version: string
): string =>
  [
    `Qortal Hub ${version}`,
    ...faults.map(({ source, title, place }) =>
      [`[${source}] ${title}`, ...place.map((line) => `  ${line}`)].join('\n')
    ),
  ].join('\n\n');
