import type { Messages } from './en';
import { locales, resolveLocale } from './locales';

export type { Messages } from './en';

export const locale = resolveLocale(import.meta.env.VITE_LOCALE);

export const strings: Messages = locales[locale];
