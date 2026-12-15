import { config } from '../config';
import { Divider } from './Divider';

export function Header() {
  return (
    <header className="hero">
      <h1 className="hero__title">{config.eventTitle}</h1>
      <p className="hero__subtitle">{config.eventSubtitle}</p>
      <Divider />
    </header>
  );
}
