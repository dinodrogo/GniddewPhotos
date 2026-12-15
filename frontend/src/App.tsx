import { useEffect, useState } from 'react';
import { CodeForm } from './components/CodeForm';
import { Header } from './components/Header';
import { UploadScreen } from './components/UploadScreen';
import { config } from './config';
import { Api } from './lib/api';
import { HttpError } from './lib/errors';
import type { SizeLimits } from './lib/media';
import { loadCode, saveCode } from './lib/storage';
import { strings } from './strings';

type Session =
  | { phase: 'entry'; code: string; error?: string }
  | { phase: 'verifying'; code: string }
  | { phase: 'ready'; api: Api; limits: SizeLimits };

function initialSession(): Session {
  const code = loadCode();
  return code ? { phase: 'verifying', code } : { phase: 'entry', code: '' };
}

function Content() {
  const [session, setSession] = useState<Session>(initialSession);

  useEffect(() => {
    if (session.phase !== 'verifying') return;
    const { code } = session;
    const api = new Api(config.apiUrl, code);
    let cancelled = false;

    api.verify().then(
      (limits) => {
        if (cancelled) return;
        saveCode(code);
        setSession({ phase: 'ready', api, limits });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof HttpError && error.status === 403) {
          saveCode('');
          setSession({ phase: 'entry', code, error: strings.codeInvalid });
        } else {
          setSession({ phase: 'entry', code, error: strings.codeNetworkError });
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [session]);

  switch (session.phase) {
    case 'entry':
      return (
        <CodeForm
          initialCode={session.code}
          error={session.error}
          onSubmit={(code) => setSession({ phase: 'verifying', code })}
        />
      );
    case 'verifying':
      return (
        <p className="status-message" role="status">
          {strings.codeChecking}
        </p>
      );
    case 'ready':
      return <UploadScreen api={session.api} limits={session.limits} />;
  }
}

export function App() {
  return (
    <div className="page">
      <Header />
      <main className="main">
        {config.apiUrl ? (
          <Content />
        ) : (
          <p className="alert" role="alert">
            {strings.configMissing}
          </p>
        )}
      </main>
    </div>
  );
}
