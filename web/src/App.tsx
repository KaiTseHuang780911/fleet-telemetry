import { Fleet } from './fleet/Fleet';
import { Nav } from './Nav';
import { Reconciliation } from './reconciliation/Reconciliation';
import { useRoute, type Route } from './routes';

/**
 * The shell: navigation, and whichever screen the hash names.
 */
export function App(): React.JSX.Element {
  const route = useRoute();

  return (
    <main>
      <Nav current={route.name} />
      {screenFor(route)}
    </main>
  );
}

function screenFor(route: Route): React.JSX.Element {
  switch (route.name) {
    case 'fleet':
      return <Fleet />;
    case 'reconciliation':
      return <Reconciliation />;
    case 'vehicle':
      // The vehicle screen arrives in slice 3c. Nothing links here yet, so
      // this is reachable only by typing the hash, and it lands on the board
      // like any other unrecognised route.
      return <Fleet />;
  }
}
