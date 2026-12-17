import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { locales, resolveLocale, type Locale } from './src/i18n/locales.ts';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function eventPage(): Plugin {
  let lang: Locale = resolveLocale(undefined);
  let title = '';
  return {
    name: 'event-page',
    configResolved(config) {
      lang = resolveLocale(config.env.VITE_LOCALE);
      const value: unknown = config.env.VITE_EVENT_TITLE;
      title = typeof value === 'string' && value.trim() ? value.trim() : locales[lang].defaultTitle;
    },
    transformIndexHtml(html) {
      return html
        .replace('__LANG__', lang)
        .replace('__EVENT_TITLE__', escapeHtml(title))
        .replace('__DESCRIPTION__', escapeHtml(locales[lang].metaDescription));
    },
  };
}

export default defineConfig({
  plugins: [react(), eventPage()],
  build: {
    // Inlined data: fonts would be blocked by the font-src 'self' CSP in public/_headers.
    assetsInlineLimit: 0,
  },
});
