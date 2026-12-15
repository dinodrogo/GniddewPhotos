import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { strings } from './src/strings.ts';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function eventTitle(): Plugin {
  let title = strings.defaultTitle;
  return {
    name: 'event-title',
    configResolved(config) {
      const value: unknown = config.env.VITE_EVENT_TITLE;
      if (typeof value === 'string' && value.trim()) title = value.trim();
    },
    transformIndexHtml(html) {
      return html.replace('__EVENT_TITLE__', escapeHtml(title));
    },
  };
}

export default defineConfig({
  plugins: [react(), eventTitle()],
  build: {
    // Inlined data: fonts would be blocked by the font-src 'self' CSP in public/_headers.
    assetsInlineLimit: 0,
  },
});
