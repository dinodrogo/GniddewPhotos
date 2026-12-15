import { useId, useState, type FormEvent } from 'react';
import { strings } from '../strings';

interface CodeFormProps {
  initialCode: string;
  error?: string;
  onSubmit: (code: string) => void;
}

export function CodeForm({ initialCode, error, onSubmit }: CodeFormProps) {
  const [code, setCode] = useState(initialCode);
  const inputId = useId();
  const helpId = useId();
  const errorId = useId();

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = code.trim();
    if (trimmed) onSubmit(trimmed);
  };

  return (
    <form className="card stack" onSubmit={handleSubmit} noValidate>
      <h2 className="card__title">{strings.codeHeading}</h2>
      <p id={helpId} className="muted">
        {strings.codeHelp}
      </p>
      <div className="field">
        <label className="field__label" htmlFor={inputId}>
          {strings.codeLabel}
        </label>
        <input
          id={inputId}
          className="field__input field__input--code"
          type="text"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          required
          aria-describedby={error ? `${helpId} ${errorId}` : helpId}
          aria-invalid={error ? true : undefined}
          autoFocus
        />
      </div>
      {error && (
        <p id={errorId} className="alert" role="alert">
          {error}
        </p>
      )}
      <button className="button button--primary" type="submit" disabled={!code.trim()}>
        {strings.codeSubmit}
      </button>
    </form>
  );
}
