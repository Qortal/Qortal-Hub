import { createStore } from 'jotai';
import { beforeEach, describe, expect, it } from 'vitest';
import { userInfoAtom } from '../../atoms/global';
import {
  readHomeLayout,
  saveHomeLayout,
  withHomePanelShown,
} from '../Group/HomeDesktop/homeLayout';
import { addSavedWidget } from './homeWidgets';
import {
  HOME_WIDGETS_DEVICE_STORAGE_KEY,
  homeWidgetsStorageKey,
  savedHomeWidgetsAtom,
} from './savedHomeWidgets';

const stored = (address: string) =>
  JSON.parse(window.localStorage.getItem(homeWidgetsStorageKey(address))!);

const signedIn = (address: string | null) => {
  const store = createStore();
  store.set(userInfoAtom, address ? { address } : null);
  return store;
};

const names = (list: { name: string }[]) => list.map((w) => w.name);

describe('savedHomeWidgetsAtom', () => {
  beforeEach(() => localStorage.clear());

  it('saves the list cleaned, and updates it from the current one', () => {
    const store = signedIn('QA');
    store.set(savedHomeWidgetsAtom, (list) =>
      addSavedWidget(list, { name: 'Clock', identifier: null }, 4)
    );
    store.set(savedHomeWidgetsAtom, (list) =>
      addSavedWidget(list, { name: 'Torq', identifier: 'go-widget-news' }, 4)
    );
    expect(
      stored('QA').map((w: { name: string; y: number }) => [w.name, w.y])
    ).toEqual([
      ['Clock', 0],
      ['Torq', 5],
    ]);
    expect(store.get(savedHomeWidgetsAtom)).toHaveLength(2);
  });

  it('keeps a list per account, and follows the account signed in', () => {
    const store = signedIn('QA');
    store.set(savedHomeWidgetsAtom, (list) =>
      addSavedWidget(list, { name: 'Clock', identifier: null }, 4)
    );
    store.set(userInfoAtom, { address: 'QB' });
    expect(store.get(savedHomeWidgetsAtom)).toEqual([]);
    store.set(savedHomeWidgetsAtom, (list) =>
      addSavedWidget(list, { name: 'Torq', identifier: null }, 4)
    );
    expect(names(store.get(savedHomeWidgetsAtom))).toEqual(['Torq']);
    store.set(userInfoAtom, { address: 'QA' });
    expect(names(store.get(savedHomeWidgetsAtom))).toEqual(['Clock']);
    // The PC's old list is left as it was, for older Hubs.
    expect(
      window.localStorage.getItem(HOME_WIDGETS_DEVICE_STORAGE_KEY)
    ).toBeNull();
  });

  it('has no widgets signed out, and saves none', () => {
    const store = signedIn(null);
    expect(store.get(savedHomeWidgetsAtom)).toEqual([]);
    store.set(savedHomeWidgetsAtom, (list) =>
      addSavedWidget(list, { name: 'Clock', identifier: null }, 4)
    );
    expect(store.get(savedHomeWidgetsAtom)).toEqual([]);
    expect(window.localStorage.length).toBe(0);
  });

  it('starts an account from the PC’s old list once, then keeps its own', () => {
    window.localStorage.setItem(
      HOME_WIDGETS_DEVICE_STORAGE_KEY,
      JSON.stringify([{ name: 'Clock', identifier: null }])
    );
    const store = signedIn('QA');
    expect(names(store.get(savedHomeWidgetsAtom))).toEqual(['Clock']);
    expect(names(stored('QA'))).toEqual(['Clock']);
    // Taken: hiding the Widgets window now changes nothing in the list.
    saveHomeLayout(
      'QA',
      withHomePanelShown(readHomeLayout('QA'), 'widgets', false)
    );
    expect(names(signedIn('QA').get(savedHomeWidgetsAtom))).toEqual(['Clock']);
  });

  it('starts an account whose Home hid the Widgets window with none', () => {
    window.localStorage.setItem(
      HOME_WIDGETS_DEVICE_STORAGE_KEY,
      JSON.stringify([{ name: 'Clock', identifier: null }])
    );
    saveHomeLayout(
      'QB',
      withHomePanelShown(readHomeLayout('QB'), 'widgets', false)
    );
    expect(signedIn('QB').get(savedHomeWidgetsAtom)).toEqual([]);
    expect(stored('QB')).toEqual([]);
    // Shown again later, it still has none of the PC's list.
    saveHomeLayout(
      'QB',
      withHomePanelShown(readHomeLayout('QB'), 'widgets', true)
    );
    expect(signedIn('QB').get(savedHomeWidgetsAtom)).toEqual([]);
  });

  it('gives the PC’s old list after the first account only to accounts used here before', () => {
    window.localStorage.setItem(
      HOME_WIDGETS_DEVICE_STORAGE_KEY,
      JSON.stringify([{ name: 'Clock', identifier: null }])
    );
    // An account with a Home layout of its own here before the update.
    saveHomeLayout('QUsed', readHomeLayout('QUsed'));
    expect(names(signedIn('QFirst').get(savedHomeWidgetsAtom))).toEqual([
      'Clock',
    ]);
    // A new account doesn't get someone else's widgets.
    expect(signedIn('QNew').get(savedHomeWidgetsAtom)).toEqual([]);
    expect(names(signedIn('QUsed').get(savedHomeWidgetsAtom))).toEqual([
      'Clock',
    ]);
  });

  it('reads a damaged list as empty', () => {
    window.localStorage.setItem(homeWidgetsStorageKey('QA'), '{oops');
    expect(signedIn('QA').get(savedHomeWidgetsAtom)).toEqual([]);
  });
});
