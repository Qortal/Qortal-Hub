import { ThemeProvider } from '@mui/material/styles';
import { render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The minting window is 1180 px wide wherever Hub has room for that. Its two
// columns must follow that width, not Hub's: zooming Hub in makes Hub's own
// width smaller (a 1728 px Hub at 120 % counts as 1440 px) while the window
// keeps its 1180 px.
//
// jsdom lays nothing out, so these tests read the CSS the window's parts get
// and apply its min-width rules themselves: @media ones to Hub's width,
// @container ones to the window's width inside its 1 px border.

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://127.0.0.1:12391',
}));
vi.mock('../../background/background.ts', () => ({
  getFee: vi.fn(async () => ({ fee: '0.01' })),
}));

import '../../i18n/i18n';
import { darkTheme } from '../../styles/theme-dark';
import { Minting } from './Minting';

const ADDRESS = 'QPublisherAddress00000000000000000';

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = url.slice('http://127.0.0.1:12391'.length);
      let body: unknown = {};
      if (path === '/admin/mintingaccounts') body = [];
      else if (path.startsWith('/addresses/rewardshares')) body = [];
      else if (path === '/addresses/online/levels') body = [];
      else if (path === '/admin/status')
        body = { isSynchronizing: false, syncPercent: 100, height: 10 };
      else if (path === `/addresses/${ADDRESS}`)
        body = { address: ADDRESS, level: 1 };
      return { ok: true, json: async () => body, text: async () => '' };
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Rule = { at: string | null; selector: string; body: string };

// Emotion writes each rule as `.css-x{…}` or `@media (…){.css-x{…}}`.
function cssRules(): Rule[] {
  const text = [...document.querySelectorAll('style')]
    .map((style) => style.textContent ?? '')
    .join('\n');
  const rules: Rule[] = [];
  const rule = /(@[^{}]+)\{([^{}]+)\{([^{}]*)\}\}|([^{}@]+)\{([^{}]*)\}/g;
  for (const m of text.matchAll(rule)) {
    if (m[1]) {
      rules.push({ at: m[1].trim(), selector: m[2].trim(), body: m[3] });
    } else {
      rules.push({ at: null, selector: m[4].trim(), body: m[5] });
    }
  }
  return rules;
}

type Widths = { hub: number; window: number };

function holds(at: string, widths: Widths): boolean {
  if (at === '@media print') return false;
  const m =
    /^@(media|container minting-window)\s*\(min-width:\s*([\d.]+)px\)$/.exec(
      at
    );
  if (!m) throw new Error(`no rule here reads ${at}`);
  return Number(m[2]) <= (m[1] === 'media' ? widths.hub : widths.window - 2);
}

/** The last value `property` gets on `el` at these widths. */
function valueAt(el: Element, property: string, widths: Widths) {
  const own = [...el.classList].map((name) => `.${name}`);
  const declaration = new RegExp(`(?:^|;)${property}:([^;]+)`);
  let value: string | undefined;
  for (const rule of cssRules()) {
    if (!own.includes(rule.selector)) continue;
    if (rule.at && !holds(rule.at, widths)) continue;
    const m = declaration.exec(rule.body);
    if (m) value = m[1].trim();
  }
  return value;
}

async function openWindow() {
  const store = createStore();
  render(
    <Provider store={store}>
      <ThemeProvider theme={darkTheme}>
        <Minting
          setIsOpenMinting={vi.fn()}
          myAddress={ADDRESS}
          show={vi.fn(async () => true)}
        />
      </ThemeProvider>
    </Provider>
  );
  const status = await screen.findByText(/current status/i);
  let columns = status.parentElement;
  while (columns && !valueAt(columns, 'grid-template-columns', STEPS[0])) {
    columns = columns.parentElement;
  }
  if (!columns) throw new Error('no columns around the status');
  const right = [...columns.children].find((child) => child.contains(status));
  const paper = columns.closest('.MuiDialog-paper');
  return { columns, right, paper };
}

const TWO = '360px minmax(0, 1fr)';
const ONE = 'minmax(0, 1fr)';

// A Hub 1728 px wide at Hub's zoom steps (half a Chromium zoom level each,
// ×1.0954). The window is min(1180px, 100vw - 48px) from 900 px up.
const STEPS = [
  { zoom: '100 %', hub: 1728, window: 1180, columns: TWO },
  { zoom: '120 %', hub: 1440, window: 1180, columns: TWO },
  { zoom: '144 %', hub: 1200, window: 1152, columns: TWO },
  { zoom: '172.8 %', hub: 1000, window: 952, columns: TWO },
  { zoom: '189.3 %', hub: 913, window: 865, columns: ONE },
];

describe('Minting window layout', () => {
  it('is a container the size of the window', async () => {
    const { paper } = await openWindow();
    expect(valueAt(paper, 'container-name', STEPS[0])).toBe('minting-window');
    expect(valueAt(paper, 'container-type', STEPS[0])).toBe('inline-size');
  });

  it.each(STEPS)(
    'at $zoom zoom has the columns of a $window px window',
    async (step) => {
      const { columns, right } = await openWindow();
      expect(valueAt(columns, 'grid-template-columns', step)).toBe(
        step.columns
      );
      // A line and some room between two columns, none above one.
      if (step.columns === TWO) {
        expect(valueAt(right, 'border-left', step)).toMatch(/^1px solid/);
        expect(valueAt(right, 'padding-left', step)).toBe('24px');
      } else {
        expect(valueAt(right, 'border-left', step) ?? 'none').toBe('none');
        expect(valueAt(right, 'padding-left', step) ?? '0px').toBe('0px');
      }
    }
  );
});
