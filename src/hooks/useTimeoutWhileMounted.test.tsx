import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTimeoutWhileMounted } from './useTimeoutWhileMounted';

describe('useTimeoutWhileMounted', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs each timer once, after its delay', () => {
    const { result } = renderHook(() => useTimeoutWhileMounted());
    const first = vi.fn();
    const second = vi.fn();
    result.current(first, 150);
    result.current(second, 300);

    vi.advanceTimersByTime(149);
    expect(first).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the timers still waiting when the view unmounts', () => {
    const { result, unmount } = renderHook(() => useTimeoutWhileMounted());
    const run = vi.fn();
    result.current(run, 150);
    result.current(run, 600);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
  });

  it('starts none once the view has unmounted', () => {
    const { result, unmount } = renderHook(() => useTimeoutWhileMounted());
    const setLater = result.current;
    unmount();

    const run = vi.fn();
    setLater(run, 150);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
  });

  it('gives the same function on every render', () => {
    const { result, rerender } = renderHook(() => useTimeoutWhileMounted());
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
