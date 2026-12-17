import { en, type Messages } from './en';
import { mk } from './mk';

export const locales = { en, mk } satisfies Record<string, Messages>;

export type Locale = keyof typeof locales;

export const DEFAULT_LOCALE: Locale = 'en';

export function isLocale(value: string): value is Locale {
  return Object.hasOwn(locales, value);
}

export function resolveLocale(value: unknown): Locale {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return isLocale(normalized) ? normalized : DEFAULT_LOCALE;
}
