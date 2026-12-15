import { strings } from './strings';

function clean(value: string | undefined): string {
  return (value ?? '').trim();
}

export const config = {
  apiUrl: clean(import.meta.env.VITE_API_URL).replace(/\/+$/, ''),
  eventTitle: clean(import.meta.env.VITE_EVENT_TITLE) || strings.defaultTitle,
  eventSubtitle: clean(import.meta.env.VITE_EVENT_SUBTITLE) || strings.defaultSubtitle,
};
