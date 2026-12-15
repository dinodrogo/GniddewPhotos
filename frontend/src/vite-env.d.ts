/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL: string;
  readonly VITE_EVENT_TITLE?: string;
  readonly VITE_EVENT_SUBTITLE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
