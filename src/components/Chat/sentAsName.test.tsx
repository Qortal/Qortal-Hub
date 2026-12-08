import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cachedNameOwner,
  chooseName,
  chosenNameFor,
  confirmedChosenName,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import {
  confirmedSentAsName,
  resetSentAsNameCache,
  SENT_AS_NAME_NOTIFY_WAIT_MS,
  sentAsNameClaim,
  sentAsNamePayload,
  useMessageSentAs,
} from './sentAsName';

vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node.test',
}));

const SENDER = 'QSenderAddress000000000000000000';
const SOMEONE = 'QSomeoneElse00000000000000000000';

/** Core's answers to /names/{name}, by name. */
let names: Record<string, { name: string; owner: string } | 'fail' | 'error'>;
const fetchMock = vi.fn(async (url: string) => {
  const name = decodeURIComponent(String(url).split('/names/')[1] ?? '');
  const known = Object.entries(names).find(
    ([key]) => key.toLowerCase() === name.toLowerCase()
  )?.[1];
  if (known === 'fail') throw new Error('node unreachable');
  if (known === 'error') {
    return { ok: false, status: 500, json: async () => ({}) } as Response;
  }
  if (!known) {
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  }
  return { ok: true, status: 200, json: async () => known } as Response;
});

const message = (asName?: unknown) => ({
  sender: SENDER,
  senderName: 'Primary Name',
  signature: 'sig-1',
  text: '<p>hello</p>',
  ...(asName === undefined ? {} : { asName }),
});

beforeEach(() => {
  localStorage.clear();
  resetChosenNameMemory();
  resetSentAsNameCache();
  names = {};
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('what a new message carries', () => {
  it('names the chosen name when it is not the primary one', () => {
    rememberAccountNames(SENDER, ['Primary Name', 'Second Name']);
    chooseName(SENDER, 'Second Name', 'Primary Name');
    expect(sentAsNamePayload(SENDER, 'Primary Name')).toEqual({
      asName: 'Second Name',
    });
  });

  it('carries nothing once the chosen name has become the primary one', () => {
    rememberAccountNames(SENDER, ['Primary Name', 'Second Name']);
    chooseName(SENDER, 'Second Name', 'Primary Name');
    // The old primary name was sold: Core now calls this one primary.
    expect(sentAsNamePayload(SENDER, 'Second Name')).toEqual({});
  });

  it('carries nothing for the primary name', () => {
    expect(sentAsNamePayload(SENDER, 'Primary Name')).toEqual({});
    chooseName(SENDER, 'Primary Name', 'Primary Name');
    expect(sentAsNamePayload(SENDER, 'Primary Name')).toEqual({});
  });

  it('carries nothing for an edit, which keeps the name its message was sent as', () => {
    rememberAccountNames(SENDER, ['Primary Name', 'Second Name']);
    chooseName(SENDER, 'Second Name', 'Primary Name');
    expect(sentAsNamePayload(SENDER, 'Primary Name', { isEdit: true })).toEqual(
      {}
    );
    expect(
      sentAsNamePayload(SENDER, 'Primary Name', { isEdit: false })
    ).toEqual({ asName: 'Second Name' });
  });
});

describe('the name a message says it was sent as', () => {
  it.each([
    ['not text', 7],
    ['empty', '  '],
    ['longer than any name', 'x'.repeat(41)],
    ['with control characters', 'Second\nName'],
  ])('is ignored when %s', (_, asName) => {
    expect(sentAsNameClaim(message(asName))).toBeNull();
  });

  it.each(['名', '名前', '🙂'])(
    'takes a name of one or two characters: %s',
    (name) => {
      // Core counts a name's UTF-8 bytes, 3 to 40: one character can be 3.
      expect(sentAsNameClaim(message(name))).toEqual({ name, sender: SENDER });
    }
  );

  it('needs a sender', () => {
    expect(sentAsNameClaim({ asName: 'Second Name' })).toBeNull();
    expect(sentAsNameClaim(message('Second Name'))).toEqual({
      name: 'Second Name',
      sender: SENDER,
    });
  });
});

describe('confirmedSentAsName (an event outside the message list)', () => {
  it('is the name once Core says the event’s author owns it', async () => {
    names['second name'] = { name: 'Second Name', owner: SENDER };
    await expect(
      confirmedSentAsName({ asName: 'second name' }, SENDER)
    ).resolves.toBe('Second Name');
  });

  it('is null for a name someone else owns', async () => {
    names['other name'] = { name: 'Other Name', owner: SOMEONE };
    await expect(
      confirmedSentAsName({ asName: 'Other Name' }, SENDER)
    ).resolves.toBeNull();
  });

  it('checks the author it is given, not one named in the payload', async () => {
    names['other name'] = { name: 'Other Name', owner: SOMEONE };
    await expect(
      confirmedSentAsName(
        { asName: 'Other Name', sender: SOMEONE, senderAddress: SOMEONE },
        SENDER
      )
    ).resolves.toBeNull();
  });

  it('is null without asking Core when there is no name or no author', async () => {
    await expect(confirmedSentAsName({}, SENDER)).resolves.toBeNull();
    await expect(confirmedSentAsName('text', SENDER)).resolves.toBeNull();
    await expect(
      confirmedSentAsName({ asName: 'Second Name' }, undefined)
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is null when Core cannot say', async () => {
    names['second name'] = 'fail';
    await expect(
      confirmedSentAsName({ asName: 'Second Name' }, SENDER)
    ).resolves.toBeNull();
  });

  it('is the name when Core answers within the time given', async () => {
    names['second name'] = { name: 'Second Name', owner: SENDER };
    await expect(
      confirmedSentAsName({ asName: 'Second Name' }, SENDER, {
        waitMs: SENT_AS_NAME_NOTIFY_WAIT_MS,
      })
    ).resolves.toBe('Second Name');
  });

  it('is null once the time given has passed without an answer, and keeps the later answer for the next event', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answer: (response: Response) => void = () => undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );
    const options = { waitMs: SENT_AS_NAME_NOTIFY_WAIT_MS };
    let settled: string | null | undefined;
    const check = confirmedSentAsName(
      { asName: 'Second Name' },
      SENDER,
      options
    ).then((name) => {
      settled = name;
      return name;
    });

    await vi.advanceTimersByTimeAsync(SENT_AS_NAME_NOTIFY_WAIT_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(check).resolves.toBeNull();

    answer({
      ok: true,
      status: 200,
      json: async () => ({ name: 'Second Name', owner: SENDER }),
    } as Response);
    // The late read finishes before the next event asks, so that event gets
    // the kept answer, not the read still under way.
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(
      confirmedSentAsName({ asName: 'Second Name' }, SENDER, options)
    ).resolves.toBe('Second Name');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('useMessageSentAs', () => {
  it('shows the name once Core says the sender owns it', async () => {
    names['second name'] = { name: 'Second Name', owner: SENDER };
    // Sent with other letters' case: shown as Core spells the name.
    const { result } = renderHook(() =>
      useMessageSentAs(message('second NAME'))
    );
    expect(result.current.senderName).toBe('Primary Name');
    await waitFor(() => expect(result.current.senderName).toBe('Second Name'));
  });

  it('keeps the primary name for a name someone else owns', async () => {
    names['other name'] = { name: 'Other Name', owner: SOMEONE };
    const { result } = renderHook(() =>
      useMessageSentAs(message('Other Name'))
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(result.current.senderName).toBe('Primary Name');
  });

  it('keeps the primary name for a name Core does not know', async () => {
    const { result } = renderHook(() =>
      useMessageSentAs(message('Nobody Name'))
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(result.current.senderName).toBe('Primary Name');
  });

  it('asks Core again after a failed read', async () => {
    names['second name'] = 'fail';
    const first = renderHook(() => useMessageSentAs(message('Second Name')));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(first.result.current.senderName).toBe('Primary Name');

    names['second name'] = { name: 'Second Name', owner: SENDER };
    const second = renderHook(() => useMessageSentAs(message('Second Name')));
    await waitFor(() =>
      expect(second.result.current.senderName).toBe('Second Name')
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks Core again after an error answer', async () => {
    names['second name'] = 'error';
    const first = renderHook(() => useMessageSentAs(message('Second Name')));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(first.result.current.senderName).toBe('Primary Name');

    names['second name'] = { name: 'Second Name', owner: SENDER };
    const second = renderHook(() => useMessageSentAs(message('Second Name')));
    await waitFor(() =>
      expect(second.result.current.senderName).toBe('Second Name')
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks Core once for messages shown together', async () => {
    names['second name'] = { name: 'Second Name', owner: SENDER };
    const first = renderHook(() => useMessageSentAs(message('Second Name')));
    const second = renderHook(() => useMessageSentAs(message('Second Name')));
    await waitFor(() => {
      expect(first.result.current.senderName).toBe('Second Name');
      expect(second.result.current.senderName).toBe('Second Name');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks Core once for many messages sent as the same name', async () => {
    names['second name'] = { name: 'Second Name', owner: SENDER };
    const first = renderHook(() => useMessageSentAs(message('Second Name')));
    await waitFor(() =>
      expect(first.result.current.senderName).toBe('Second Name')
    );
    // Known already: shown at once.
    const second = renderHook(() => useMessageSentAs(message('Second Name')));
    expect(second.result.current.senderName).toBe('Second Name');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks Core again once the account’s names show it no longer owns the name', async () => {
    names['second name'] = { name: 'Second Name', owner: SENDER };
    const first = renderHook(() => useMessageSentAs(message('Second Name')));
    await waitFor(() =>
      expect(first.result.current.senderName).toBe('Second Name')
    );

    // The name went to someone else, and the account panel read the
    // account's names again.
    names['second name'] = { name: 'Second Name', owner: SOMEONE };
    rememberAccountNames(SENDER, ['Primary Name']);
    const second = renderHook(() => useMessageSentAs(message('Second Name')));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(second.result.current.senderName).toBe('Primary Name');
  });

  it('takes the account panel’s answer without asking Core again', async () => {
    rememberAccountNames(SENDER, ['Primary Name', 'Second Name']);
    chooseName(SENDER, 'Second Name', 'Primary Name');
    const nameOwnerOf = vi.fn(async () => SENDER);
    expect(await confirmedChosenName(SENDER, nameOwnerOf)).toBe('Second Name');

    const { result } = renderHook(() =>
      useMessageSentAs(message('Second Name'))
    );
    expect(result.current.senderName).toBe('Second Name');
    expect(nameOwnerOf).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows a one-character name once Core says the sender owns it', async () => {
    names['名'] = { name: '名', owner: SENDER };
    const { result } = renderHook(() => useMessageSentAs(message('名')));
    await waitFor(() => expect(result.current.senderName).toBe('名'));
  });

  it('asks Core about no name that would not stay one part of its path', async () => {
    const { result } = renderHook(() => useMessageSentAs(message('..;x')));
    await act(async () => {});
    expect(result.current.senderName).toBe('Primary Name');
    expect(fetchMock).not.toHaveBeenCalled();
    // No answer is kept for it: the account panel, which reads the same
    // answers, asks Core in its own way.
    expect(cachedNameOwner('..;x')).toBeUndefined();
  });

  it('leaves a message without one as it is', () => {
    const plain = message();
    const { result } = renderHook(() => useMessageSentAs(plain));
    expect(result.current).toBe(plain);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('a name the account got after a chat showed it under someone else', () => {
  /**
   * A chat showed a message the name's earlier owner sent as it; then the
   * account got the name, the account panel read the account's names, and
   * the account chose it.
   */
  const getNameAfterSeeingItInChat = async () => {
    names['second name'] = { name: 'Second Name', owner: SOMEONE };
    const seen = renderHook(() =>
      useMessageSentAs({ ...message('Second Name'), sender: SOMEONE })
    );
    await waitFor(() =>
      expect(seen.result.current.senderName).toBe('Second Name')
    );
    seen.unmount();

    names['second name'] = { name: 'Second Name', owner: SENDER };
    rememberAccountNames(SENDER, ['Primary Name', 'Second Name']);
    chooseName(SENDER, 'Second Name', 'Primary Name');
  };

  it('stays chosen when a Q-App asks for the account’s name', async () => {
    await getNameAfterSeeingItInChat();
    const nameOwnerOf = vi.fn(async () => SENDER);
    await expect(confirmedChosenName(SENDER, nameOwnerOf)).resolves.toBe(
      'Second Name'
    );
    expect(chosenNameFor(SENDER)).toBe('Second Name');
  });

  it('shows on the account’s own message sent as it', async () => {
    await getNameAfterSeeingItInChat();
    const { result } = renderHook(() =>
      useMessageSentAs(message('Second Name'))
    );
    await waitFor(() => expect(result.current.senderName).toBe('Second Name'));
  });
});
