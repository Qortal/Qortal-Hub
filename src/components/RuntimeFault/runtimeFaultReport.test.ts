import { describe, expect, it } from 'vitest';
import {
  describeRuntimeFault,
  isIgnorableRuntimeFault,
  runtimeFaultReport,
} from './runtimeFaultReport';

const titleOf = (value: unknown) =>
  describeRuntimeFault(value, 'promise').title;

const parseError = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    return error;
  }
};

describe('the details of an error', () => {
  it('hold the error, its place in the code and the version', () => {
    const error = new TypeError(
      "Cannot read properties of undefined (reading 'groupId')"
    );
    error.stack = [
      `TypeError: ${error.message}`,
      '    at openGroup (file:///opt/Hub/app/assets/index-Ab12.js:10:22)',
      '    at async Object.run (capacitor-electron://-/assets/vendor.js?v=3:1:234)',
      '    at D:\\Programs\\Hub\\electron\\preload.js:7:9',
      '    at <anonymous>',
    ].join('\n');

    expect(
      runtimeFaultReport([describeRuntimeFault(error, 'error')], '1.2.3')
    ).toBe(
      [
        'Qortal Hub 1.2.3',
        '',
        "[error] TypeError: Cannot read properties of undefined (reading 'groupId')",
        '  at openGroup index-Ab12.js:10:22',
        '  at async Object.run vendor.js:1:234',
        '  at preload.js:7:9',
      ].join('\n')
    );
  });

  it('hold no text that an error quotes', () => {
    for (const text of [
      'see you at noon',
      '"noon" is "fine", see you',
      'noon',
      "it's noon",
    ]) {
      expect(titleOf(parseError(text))).toMatch(/^SyntaxError: /);
      expect(titleOf(parseError(text))).not.toMatch(/noon|see you|fine/);
    }
    expect(titleOf(new Error("Couldn't send 'see you at noon' to it"))).toBe(
      "Error: Couldn't send '…' to it"
    );
    expect(titleOf(new Error('Failed: “see you”, `at noon`'))).toBe(
      'Error: Failed: "…"'
    );
  });

  it('hold no addresses, keys or links', () => {
    const address = `Q${'a1B2c3D4e'.repeat(4)}`.slice(0, 34);
    const key = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
    const title = titleOf(
      new Error(
        `No key ${key} of ${address} at http://127.0.0.1:12391/names/Somebody?apiKey=abc`
      )
    );
    expect(title).toBe('Error: No key <…> of <address> at <link>');
  });

  it.each([
    ['spawn /srv/some body/jre/bin/java ENOENT', 'spawn <path> ENOENT'],
    ['open D:\\Some Body\\notes.txt', 'open <path>'],
    [
      'connect ECONNREFUSED 192.168.1.20:12391',
      'connect ECONNREFUSED <address>',
    ],
    [
      'getaddrinfo ENOTFOUND node.example.org',
      'getaddrinfo ENOTFOUND <address>',
    ],
    ['No answer from node.example.org:12391', 'No answer from <address>'],
    [
      `No key for Q${'aBcDeFgHj'.repeat(4).slice(0, 33)}`,
      'No key for <address>',
    ],
    ['Die Gruppe „Beispiel“ fehlt', 'Die Gruppe "…" fehlt'],
    ['Le groupe « Exemple » manque', 'Le groupe "…" manque'],
    ['「例」が見つかりません', '"…"が見つかりません'],
    ['‘Example’ is closed', '"…" is closed'],
  ])('hold no paths, node addresses or quoted names: %s', (message, title) => {
    expect(titleOf(new Error(message))).toBe(`Error: ${title}`);
  });

  it.each([
    // Quotes and brackets are not written differently in a link.
    [
      `Core answered 500 for http://127.0.0.1:12391/names/${encodeURIComponent("Bob's tea (club)")}?limit=1`,
      'Core answered 500 for <link>',
    ],
    ['See (http://node/a), then wait', 'See (<link>), then wait'],
    [
      "Looked in: C:\\Users\\O'Brien\\qortal\\apikey.txt (refused by Core), D:\\Some Body (work)\\qortal\\apikey.txt (empty).",
      'Looked in: <path> (refused by Core), <path> (empty).',
    ],
    [
      'spawn C:\\Program Files (x86)\\Some Body\\ffmpeg.exe ENOENT',
      'spawn <path> ENOENT',
    ],
    [
      'ffmpeg: /home/Some Body/My holiday (old).mp4: No such file',
      'ffmpeg: <path>: No such file',
    ],
    [
      "ENOENT: no such file or directory, rename '/home/a/The boys' night.mp4' -> '/home/a/b'",
      "ENOENT: no such file or directory, rename '…'",
    ],
    ['Answer: {"error":1,"message":"see you at no', 'Answer: {"…"'],
    ["Not sent: 'see you at no", "Not sent: '…'"],
  ])(
    'hold nothing of a link, path or quote that has quotes, brackets or no end: %s',
    (message, title) => {
      expect(titleOf(new Error(message))).toBe(`Error: ${title}`);
    }
  );

  it('hold no value that the engine puts in without quotes', () => {
    const text: unknown = 'see you (at noon';
    const errorOf = (run: () => unknown): unknown => {
      try {
        return run();
      } catch (error) {
        return error;
      }
    };
    expect(titleOf(errorOf(() => 'message' in (text as object)))).toBe(
      "TypeError: Cannot use '…' operator"
    );
    expect(titleOf(errorOf(() => BigInt(text as string)))).toBe(
      'SyntaxError: Cannot convert <…> to a BigInt'
    );
    expect(titleOf(errorOf(() => new RegExp(text as string)))).toBe(
      'SyntaxError: Invalid regular expression: <…>: Unterminated group'
    );
    expect(
      titleOf(
        new TypeError(
          "Failed to execute 'fetch' on 'Window': Failed to parse URL from http:/names/Some Body"
        )
      )
    ).toBe(
      "TypeError: Failed to execute 'fetch' on 'Window': Failed to parse URL from <link>"
    );
  });

  it('say which request to Electron failed, and how', () => {
    expect(
      titleOf(
        new Error(
          "Error invoking remote method 'reticulum:chat-send': Error: EACCES: permission denied, open '/home/some body/x'"
        )
      )
    ).toBe(
      "Error: Error invoking remote method 'reticulum:chat-send': Error: EACCES: permission denied, open '…'"
    );
  });

  it('take no name of an object for a kind of error', () => {
    expect(titleOf({ name: 'Somebody', message: 'not found' })).toBe(
      'Error: not found'
    );
    expect(titleOf(new DOMException('gone', 'AbortError'))).toBe(
      'AbortError: gone'
    );
  });

  it('are found at once in a message of any length, and cut no address in two', () => {
    const start = performance.now();
    const long = describeRuntimeFault(
      new Error('ab12'.repeat(20_000)),
      'promise'
    );
    expect(performance.now() - start).toBeLessThan(1000);
    expect(long.title).toBe('Error: …');

    const address = `Q${'a1B2c3D4e'.repeat(4)}`.slice(0, 34);
    const title = titleOf(
      new Error(`${'x1'.repeat(990)} ${address} ${'y'.repeat(50)}`)
    );
    expect(title).toBe('Error: <…> …');
  });

  it.each([
    'e.map is not a function',
    'Failed to fetch',
    'Group and/or channel is closed',
    'Request failed with status 404: not found',
  ])('keep what tells of nobody: %s', (message) => {
    expect(titleOf(new Error(message))).toBe(`Error: ${message}`);
  });

  it('keep the number and the link of a React error, without its values', () => {
    expect(
      titleOf(
        new Error(
          'Minified React error #31; visit https://react.dev/errors/31?args[]=see%20you for the full message'
        )
      )
    ).toBe(
      'Error: Minified React error #31; visit https://react.dev/errors/31 for the full message'
    );
  });

  it('keep the names that the browser itself quotes', () => {
    const message = "Failed to execute 'postMessage' on 'Window'";
    expect(titleOf(new Error(message))).toBe(`Error: ${message}`);
  });

  it('say nothing of an object but its code and message', () => {
    expect(titleOf({ body: 'see you', message: 'Group is closed' })).toBe(
      'Error: Group is closed'
    );
    expect(titleOf({ body: 'see you', error: 'closed' })).toBe('Error: closed');
    expect(titleOf({ body: 'see you' })).toBe('Error: no message');
    expect(titleOf({ message: { text: 'see you' } })).toBe('Error: no message');
    expect(titleOf(undefined)).toBe('Error: no message');
    expect(titleOf('node is off')).toBe('Error: node is off');
  });

  it('take no line of the message for a place in the code', () => {
    const error = new Error('first\n    at noon we meet\nlast');
    expect(describeRuntimeFault(error, 'error').place.join()).not.toContain(
      'noon'
    );
  });

  it('are short', () => {
    expect(titleOf(new Error('word '.repeat(500))).length).toBeLessThan(320);
  });
});

describe('errors that need no notice', () => {
  it('are the resize note and a request that timed out', () => {
    expect(
      isIgnorableRuntimeFault(
        'ResizeObserver loop completed with undelivered notifications.'
      )
    ).toBe(true);
    expect(
      isIgnorableRuntimeFault({
        error: 'timeout',
        message: 'Request timed out after 30000 ms',
      })
    ).toBe(true);
    expect(isIgnorableRuntimeFault(new Error('timeout'))).toBe(false);
    expect(isIgnorableRuntimeFault(undefined)).toBe(false);
  });
});
