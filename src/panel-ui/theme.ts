/**
 * Light, dark, or whatever the device uses. The resolved theme is written to <html data-theme>,
 * which is the only thing app.css looks at.
 */
export type ThemeChoice = 'system' | 'light' | 'dark';

const KEY = 'gapi.theme';
const dark = window.matchMedia('(prefers-color-scheme: dark)');

/** Storage can be blocked (private mode, policy); a preference is never worth a crash. */
export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice simply does not outlive this page.
  }
}

let choice: ThemeChoice = (() => {
  const saved = readPref(KEY);
  return saved === 'light' || saved === 'dark' ? saved : 'system';
})();

function apply(): void {
  document.documentElement.dataset.theme = choice === 'system' ? (dark.matches ? 'dark' : 'light') : choice;
}

export const getTheme = (): ThemeChoice => choice;

export function setTheme(next: ThemeChoice): void {
  choice = next;
  writePref(KEY, next);
  apply();
}

dark.addEventListener('change', apply);
apply();
