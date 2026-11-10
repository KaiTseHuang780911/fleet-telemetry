import { hrefFor, type Route } from './routes';

/**
 * Plain anchors with hash hrefs, not buttons calling a navigate() function.
 *
 * The browser does the work: middle-click opens a new tab, the link is
 * copyable, and the back button is handled without any code. A button would
 * have to reimplement all three badly.
 */
export function Nav({ current }: { current: Route['name'] }): React.JSX.Element {
  return (
    <nav aria-label="Screens">
      <NavLink route={{ name: 'fleet' }} label="Fleet" current={current} />
      <NavLink route={{ name: 'reconciliation' }} label="Reconciliation" current={current} />
    </nav>
  );
}

function NavLink({
  route,
  label,
  current,
}: {
  route: Route;
  label: string;
  current: Route['name'];
}): React.JSX.Element {
  const active = route.name === current;
  return (
    <a
      href={hrefFor(route)}
      className={active ? 'nav-link nav-link-active' : 'nav-link'}
      // aria-current is how a screen reader is told which of these is the page
      // you are on; the colour alone conveys it only to people who can see it.
      aria-current={active ? 'page' : undefined}
    >
      {label}
    </a>
  );
}
