// 셸 명령 코드블럭 판별 및 결정적 키 추출(서버·브라우저 공용 순수 모듈).
import { Marked } from './vendor/marked.js';

export const SHELL_LANGUAGES = new Set([
  'powershell',
  'ps1',
  'pwsh',
  'bash',
  'sh',
  'shell',
  'zsh',
  'cmd',
  'bat',
]);

const lexer = new Marked({ gfm: true, breaks: false });

export function normalizeLanguage(lang) {
  return String(lang ?? '').trim().split(/\s+/)[0].toLowerCase();
}

export function isShellLanguage(lang) {
  return SHELL_LANGUAGES.has(normalizeLanguage(lang));
}

export function normalizeCommandText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n+$/, '');
}

// 보안 용도가 아닌 블록 식별용 동기 FNV-1a 64-bit 해시(16자리 소문자 16진수).
export function commandBlockKey(text) {
  const normalized = normalizeCommandText(text);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= BigInt(normalized.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

function walkTokens(tokens, out) {
  if (!Array.isArray(tokens)) return;
  for (const token of tokens) {
    if (!token || typeof token !== 'object') continue;
    if (token.type === 'code' && isShellLanguage(token.lang)) {
      const normalized = normalizeCommandText(token.text);
      if (normalized.trim()) {
        out.add(commandBlockKey(normalized));
      }
    }
    if (Array.isArray(token.tokens)) walkTokens(token.tokens, out);
    if (Array.isArray(token.items)) {
      for (const item of token.items) {
        if (Array.isArray(item?.tokens)) walkTokens(item.tokens, out);
      }
    }
    if (Array.isArray(token.header)) {
      for (const cell of token.header) if (Array.isArray(cell?.tokens)) walkTokens(cell.tokens, out);
    }
    if (Array.isArray(token.rows)) {
      for (const row of token.rows) {
        if (Array.isArray(row)) {
          for (const cell of row) if (Array.isArray(cell?.tokens)) walkTokens(cell.tokens, out);
        }
      }
    }
  }
}

/** 마크다운 문자열(또는 문자열 배열)에서 셸 명령 코드블럭의 고유 키 목록을 추출한다. */
export function extractCommandKeys(sources) {
  const list = Array.isArray(sources) ? sources : [sources];
  const keys = new Set();
  for (const raw of list) {
    const text = String(raw ?? '').replace(/^\uFEFF/, '');
    if (!text.includes('```') && !text.includes('~~~')) continue;
    try {
      walkTokens(lexer.lexer(text), keys);
    } catch {
      // 불완전한 마크다운은 무시한다.
    }
  }
  return [...keys];
}

export function isValidCommandKey(key) {
  return typeof key === 'string' && /^[0-9a-f]{16}$/.test(key);
}
