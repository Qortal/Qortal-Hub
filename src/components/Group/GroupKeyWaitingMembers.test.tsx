import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options: { count?: number } = {}) =>
      options.count === undefined ? key : `${key}:${options.count}`,
  }),
}));

import {
  GroupKeyWaitingAvatars,
  GroupKeyWaitingMembers,
} from './GroupKeyWaitingMembers';

const NAMED = 'QNamedMemberPlaceholder0000000000';
const UNNAMED = 'QUnnamedMemberPlaceholder00000000';
const SPACED = 'QSpacedNamePlaceholder00000000000';
const LATER = 'QLaterMemberPlaceholder0000000000';
let names: Record<string, string | null>;

beforeEach(() => {
  names = { [NAMED]: 'Member One', [SPACED]: 'Name/With Slash' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const address = decodeURIComponent(String(url).split('/').pop() ?? '');
      const name = names[address];
      if (name === null)
        return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ name }) };
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const list = () =>
  screen.getByRole('list', { name: 'group:key_prompt.waiting_members' });

describe('the members waiting for the group key, in the key prompt', () => {
  it('shows each with their picture and name, else their address', async () => {
    render(
      <GroupKeyWaitingMembers
        waiting={{ addresses: [NAMED, UNNAMED], unnamed: 0 }}
      />
    );
    expect(await within(list()).findByText('Member One')).toBeInTheDocument();
    expect(within(list()).getByText('QUnname…00000')).toBeInTheDocument();
    const picture = within(list()).getByRole('img', { name: 'Member One' });
    expect(picture).toHaveAttribute(
      'src',
      'http://node/arbitrary/THUMBNAIL/Member%20One/qortal_avatar?async=true'
    );
  });

  it("puts a name into the picture's address as one path part", async () => {
    render(
      <GroupKeyWaitingMembers waiting={{ addresses: [SPACED], unnamed: 0 }} />
    );
    const picture = await within(list()).findByRole('img', {
      name: 'Name/With Slash',
    });
    expect(picture.getAttribute('src')).toContain(
      '/THUMBNAIL/Name%2FWith%20Slash/qortal_avatar'
    );
  });

  it('names five and counts the rest, also members it has no address for', () => {
    const addresses = Array.from(
      { length: 7 },
      (_, index) => `QWaitingMember${index}Placeholder000000`
    );
    render(<GroupKeyWaitingMembers waiting={{ addresses, unnamed: 2 }} />);
    expect(within(list()).getAllByRole('listitem')).toHaveLength(6);
    expect(
      within(list()).getByText('group:key_prompt.waiting_more:4')
    ).toBeInTheDocument();
  });

  it('shows nothing when no one can be named', () => {
    const { container } = render(
      <GroupKeyWaitingMembers waiting={{ addresses: [], unnamed: 3 }} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the address while Core can't give the name, and asks again later", async () => {
    names[LATER] = null;
    const first = render(
      <GroupKeyWaitingMembers waiting={{ addresses: [LATER], unnamed: 0 }} />
    );
    expect(
      await within(list()).findByText('QLaterM…00000')
    ).toBeInTheDocument();
    first.unmount();
    names[LATER] = 'Member Two';
    render(
      <GroupKeyWaitingMembers waiting={{ addresses: [LATER], unnamed: 0 }} />
    );
    expect(await within(list()).findByText('Member Two')).toBeInTheDocument();
  });
});

describe("the waiting members' pictures, in a bell entry", () => {
  it('shows up to three, named or by address', () => {
    render(
      <GroupKeyWaitingAvatars
        members={[
          { address: NAMED, name: 'Member One' },
          { address: UNNAMED, name: '' },
          { address: 'QThirdPlaceholder0000000000000000', name: 'Third' },
          { address: 'QFourthPlaceholder000000000000000', name: 'Fourth' },
          { address: 7, name: 'Not an address' },
        ]}
      />
    );
    expect(screen.getByRole('img', { name: 'Member One' })).toHaveAttribute(
      'src',
      'http://node/arbitrary/THUMBNAIL/Member%20One/qortal_avatar?async=true'
    );
    expect(screen.getByText('Q')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Third' })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Fourth' })).toBeNull();
    expect(screen.queryByRole('img', { name: 'Not an address' })).toBeNull();
  });
});
