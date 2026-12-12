import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appTabIdsOutsideStrip,
  reloadAppOutsideStrip,
  resetAppsOutsideStrip,
  showAppOutsideStrip,
  subscribeToAppsOutsideStrip,
} from './useAppsOutsideStrip';

afterEach(() => {
  resetAppsOutsideStrip();
});

describe('Q-Apps shown outside the tab strip', () => {
  it('lists each tab id once, until the last app shown as it goes', () => {
    const hideFirst = showAppOutsideStrip('5558588', vi.fn());
    const hideSecond = showAppOutsideStrip(5558588, vi.fn());
    expect(appTabIdsOutsideStrip()).toEqual(['5558588']);

    hideFirst();
    expect(appTabIdsOutsideStrip()).toEqual(['5558588']);
    hideSecond();
    expect(appTabIdsOutsideStrip()).toEqual([]);
  });

  it('reloads every app shown as the tab id, and says when there is none', () => {
    const first = vi.fn();
    const second = vi.fn();
    const other = vi.fn();
    showAppOutsideStrip('tab', first);
    showAppOutsideStrip('tab', second);
    showAppOutsideStrip('other', other);

    expect(reloadAppOutsideStrip('tab')).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    expect(reloadAppOutsideStrip('none')).toBe(false);
  });

  it('tells its listeners of each change, until they leave', () => {
    const listener = vi.fn();
    const leave = subscribeToAppsOutsideStrip(listener);
    const hideFirst = showAppOutsideStrip('tab', vi.fn());
    const hideSecond = showAppOutsideStrip('other', vi.fn());
    expect(listener).toHaveBeenCalledTimes(2);

    hideFirst();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(appTabIdsOutsideStrip()).toEqual(['other']);

    leave();
    hideSecond();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('forgets every app and every listener on a reset for tests', () => {
    const reload = vi.fn();
    const listener = vi.fn();
    showAppOutsideStrip('tab', reload);
    subscribeToAppsOutsideStrip(listener);

    resetAppsOutsideStrip();

    expect(appTabIdsOutsideStrip()).toEqual([]);
    expect(reloadAppOutsideStrip('tab')).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    showAppOutsideStrip('next', vi.fn());
    expect(listener).not.toHaveBeenCalled();
    expect(appTabIdsOutsideStrip()).toEqual(['next']);
  });
});
