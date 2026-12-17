# Frontend

The guest upload page: React, Vite and TypeScript, no UI framework. It is a static site
deployed to Cloudflare Pages (or any static host). Setup of the whole project is in the
[root README](../README.md).

```sh
cp .env.example .env
npm install
npm run dev        # local development
npm run build      # typecheck and build to dist/
npm run deploy     # build and deploy with Wrangler
```

## Settings

All settings are read at build time. On Cloudflare, set them as **build** variables, not
runtime variables.

| Variable              | Required | What                                                    |
| --------------------- | -------- | ------------------------------------------------------- |
| `VITE_API_URL`        | yes      | The `ApiUrl` output of the backend deploy               |
| `VITE_EVENT_TITLE`    | no       | Page heading and tab title, e.g. `Ana & Marko`           |
| `VITE_EVENT_SUBTITLE` | no       | Line under the heading, e.g. the date                   |
| `VITE_LOCALE`         | no       | Page language: `en` (default) or `mk`                   |

Without a title or subtitle the page uses the language's defaults ("Our Wedding" in
English). Write the title and subtitle in the same language as `VITE_LOCALE`.

## Languages

| Code | Language   | File                 |
| ---- | ---------- | -------------------- |
| `en` | English    | `src/i18n/en.ts`     |
| `mk` | Macedonian | `src/i18n/mk.ts`     |

The language is picked once per build with `VITE_LOCALE`, which also sets the page's
`lang` attribute so screen readers and spell checkers use the right language. File sizes
use the language's decimal separator (for example `1,5 MB` in Macedonian) in browsers
that ship that language's number data, which all major mobile browsers do.

### Adding a language

1. Copy `src/i18n/en.ts` to `src/i18n/<code>.ts`, where `<code>` is the language's
   [BCP 47 code](https://www.iana.org/assignments/language-subtag-registry), e.g. `de`.
2. Change the export to `export const de: Messages = { ... }` with
   `import type { Messages } from './en';` and translate every value.
3. Register it in `src/i18n/locales.ts`: `export const locales = { en, mk, de } ...`.
4. Add it to the table above and run `npm run typecheck`. The build fails if a string is
   missing, extra, or has the wrong shape, so a translation cannot be half done.

Texts with a count are functions. Languages count differently (Macedonian treats 21 like
1, Polish has separate forms for 2 to 4), so use the `plural` helper rather than
`count === 1`:

```ts
import { plural } from './plural';

summaryFailed: (count: number) =>
  plural('de', count, { one: `${count} Upload fehlgeschlagen`, other: `${count} Uploads fehlgeschlagen` }),
```

Or avoid the problem with a label style such as `Failed uploads: ${count}`, which the
Macedonian file does.

The bundled fonts cover Latin, Cyrillic and Vietnamese (the body font also covers Greek).
Other scripts fall back to the system font.
