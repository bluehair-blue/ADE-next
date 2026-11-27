import { setIcon } from './monitor-icons.js';
const key = 'ade-monitor-theme';
for (const button of document.querySelectorAll('#theme-toggle,[data-theme-toggle]')) setIcon(button, 'theme', '화면 테마 변경');

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
  for (const button of document.querySelectorAll('#theme-toggle,[data-theme-toggle]')) {
    button.setAttribute('aria-label', '화면 테마 변경');
    button.setAttribute('aria-pressed', String(theme === 'dark'));
    button.title = theme === 'dark' ? '밝은 화면으로 전환' : '어두운 화면으로 전환';
  }
}

export function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem(key, next); } catch {}
}

try {
  applyTheme(localStorage.getItem(key) || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
} catch {
  applyTheme('dark');
}

addEventListener('storage', event => { if (event.key === key && event.newValue) applyTheme(event.newValue); });
for (const button of document.querySelectorAll('[data-theme-toggle]')) button.addEventListener('click', toggleTheme);
