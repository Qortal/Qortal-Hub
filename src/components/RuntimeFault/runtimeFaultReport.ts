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
/** How much of a message is looked through; the rest is left out unseen. */
const MAX_SEARCHED_LENGTH = 2000;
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

/** Engine messages that end in, or hold, a value without quotes around it. */
const withoutUnquotedValues = (message: string): string =>
  message
    .replace(/\b(Cannot use 'in' operator) to search for .*/, '$1')
    .replace(/\b(Cannot convert) .* (to a BigInt)\b/, '$1 <…> $2')
    .replace(/\b(Failed to parse URL from) .*/, '$1 <link>')
    .replace(
      /\b(Invalid regular expression:) \/.*\/[a-z]*: (?=[^/]*$)/,
      '$1 <…>: '
    );

/** Stands for the quotes around a name of code while other quotes are emptied. */
const KEPT_QUOTE = '\uE000';

/** What an engine or Electron itself quotes is a name of code, and helps. */
const keepNamesOfCode = (message: string): string =>
  message
    .replace(
      /\((reading|setting) '([A-Za-z_$][\w$]*)'\)/g,
      `($1 ${KEPT_QUOTE}$2${KEPT_QUOTE})`
    )
    .replace(
      /\bexecute '(\w+)' on '(\w+)'/g,
      `execute ${KEPT_QUOTE}$1${KEPT_QUOTE} on ${KEPT_QUOTE}$2${KEPT_QUOTE}`
    )
    .replace(
      /\b(invoking remote method) '([\w:.-]+)'/g,
      `$1 ${KEPT_QUOTE}$2${KEPT_QUOTE}`
    );

/**
 * An error's message without what it may hold of a person: quoted texts, links,
 * paths, network and account addresses and keys. A name that isn't quoted can't
 * be told from other words. The names of code that an engine's own messages
 * quote stay.
 */
const withoutPrivateParts = (message: string): string => {
  // Cut first: searching a text of megabytes would hold Hub up. The word that
  // the cut goes through goes too, as half an address isn't known for one.
  const start =
    message.length > MAX_SEARCHED_LENGTH
      ? message.slice(0, MAX_SEARCHED_LENGTH).replace(/(?<!\S)\S*$/, '…')
      : message;
  const text = keepNamesOfCode(
    withoutUnquotedValues(start.replace(/\s+/g, ' '))
  )
    // A link may hold quotes and brackets; those after it are not its own.
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"`]*[^\s"'`)\].,:;]/gi, (link) =>
      /^https:\/\/react\.dev\/errors\/\d+/.test(link)
        ? link.split('?')[0]
        : '<link>'
    )
    // Up to the last quote: the quoted text may have quotes of its own. Without
    // a last one, up to the end: the text was cut. Hub's languages quote in
    // different ways.
    .replace(
      /["“”„`«「『‘].*/,
      (rest) =>
        `"…"${(rest.split('"').length - 1) % 2 ? '' : (/^.+["“”`»」』’](.*)$/.exec(rest)?.[1] ?? '')}`
    )
    .replace(/(?<!\w)'(?:.*'(?!\w)|.*)/g, "'…'")
    .replace(new RegExp(KEPT_QUOTE, 'g'), "'")
    // Folders and files may have spaces, quotes and brackets in their names. A
    // file's name ends with its ending, or else at the next space.
    .replace(
      /(?<![\w</]|:(?=\/\/))(?:[a-z]:)?[\\/](?:[^\\/:"]*[\\/])*(?:[^\\/:"]*\.[a-z0-9]{1,8}(?![\w.])|[^\s\\/:"()]+)/gi,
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
    typeof name === 'string' && /^[A-Z]\w{0,60}(?<=Error|Exception)$/.test(name)
      ? name
      : 'Error';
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
