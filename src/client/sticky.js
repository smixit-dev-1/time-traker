import { useCallback, useEffect, useState } from 'react';

/*
 * Filters that survive moving between pages and tabs. They are kept in this browser until the person logs out
 * (clearStickyState runs on logout and on the next login), so each user starts fresh after signing in.
 */
const PREFIX = 'chronos.filters.';

function read(key, initial) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw != null) return JSON.parse(raw);
  } catch { /* storage blocked or bad JSON: use the default */ }
  return typeof initial === 'function' ? initial() : initial;
}

/** Like useState, but the value is remembered under `key` until logout. Values must be JSON (no Set / Map / Date). */
export function useStickyState(key, initial) {
  const [state, setState] = useState(() => ({ key, value: read(key, initial) }));
  // the key changed (e.g. another project opened in the same view): load that key's own value
  const current = state.key === key ? state : { key, value: read(key, initial) };
  if (current !== state) setState(current);
  useEffect(() => {
    try { localStorage.setItem(PREFIX + current.key, JSON.stringify(current.value)); } catch { /* storage full or blocked: the filter still works for this visit */ }
  }, [current.key, current.value]);
  const setValue = useCallback((v) => setState((s) => ({ key: s.key, value: typeof v === 'function' ? v(s.value) : v })), []);
  return [current.value, setValue];
}

/** Forget every remembered filter (on logout / login). */
export function clearStickyState() {
  try {
    Object.keys(localStorage).filter((k) => k.startsWith(PREFIX)).forEach((k) => localStorage.removeItem(k));
  } catch { /* nothing to clear */ }
}
