import { strings } from '../strings';

interface ThankYouProps {
  count: number;
  onAddMore: () => void;
}

export function ThankYou({ count, onAddMore }: ThankYouProps) {
  return (
    <section className="card thanks stack">
      <svg className="thanks__mark" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <circle cx="24" cy="24" r="21" />
        <path d="M15 24.5l6 6L33 18" />
      </svg>
      <h2 className="card__title">{strings.thanksHeading}</h2>
      <p>{strings.thanksBody(count)}</p>
      <button className="button button--primary button--large" type="button" onClick={onAddMore}>
        {strings.thanksAddMore}
      </button>
    </section>
  );
}
