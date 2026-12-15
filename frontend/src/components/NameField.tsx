import { useId } from 'react';
import { MAX_GUEST_NAME } from '../lib/queue';
import { strings } from '../strings';

interface NameFieldProps {
  value: string;
  onChange: (value: string) => void;
}

export function NameField({ value, onChange }: NameFieldProps) {
  const inputId = useId();
  const helpId = useId();

  return (
    <div className="field">
      <label className="field__label" htmlFor={inputId}>
        {strings.nameLabel} <span className="field__optional">{strings.nameOptional}</span>
      </label>
      <input
        id={inputId}
        className="field__input"
        type="text"
        value={value}
        maxLength={MAX_GUEST_NAME}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="name"
        autoCapitalize="words"
        enterKeyHint="done"
        aria-describedby={helpId}
      />
      <p id={helpId} className="field__help">
        {strings.nameHelp}
      </p>
    </div>
  );
}
