const CODE_KEY = 'gniddew.eventCode';
const NAME_KEY = 'gniddew.guestName';

function read(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function write(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Storage can be unavailable (private mode, quota); the app still works for this visit.
  }
}

export const loadCode = (): string => read(CODE_KEY);
export const saveCode = (code: string): void => write(CODE_KEY, code);
export const loadName = (): string => read(NAME_KEY);
export const saveName = (name: string): void => write(NAME_KEY, name);

/**
 * Moves a `?code=` query parameter into storage and strips it from the address bar,
 * so the code is not left in history or shared screenshots.
 */
export function captureCodeFromUrl(): void {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code')?.trim();
  if (code === undefined) return;
  if (code) saveCode(code);
  url.searchParams.delete('code');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}
