/**
 * A request that failed, with the way out of it.
 *
 * One component rather than an error paragraph per screen, because the defect
 * this replaces was never the message — all three screens printed the message
 * correctly. It was what rendered *after* it: a bare `<p className="error">`
 * is a sibling, and the branch below it went on to draw a day picker over an
 * empty day list, a map with no route, and a count of zero vehicles, none of
 * which the server had said anything about. A failure that carries its own
 * retry is harder to fall past, because the screen has to decide where to put
 * it rather than merely whether to print it.
 *
 * `retrying` disables the button while a refetch is in flight. Ten clicks on a
 * failing board should queue one request, not ten.
 */
export function Failure({
  what,
  error,
  onRetry,
  retrying,
}: {
  what: string;
  error: Error;
  onRetry: () => void;
  retrying: boolean;
}): React.JSX.Element {
  return (
    <div className="failure" role="alert">
      <p className="failure-what">Could not load {what}.</p>
      {/* The server's own words, not a rewrite of them. A dashboard whose job
          is measuring a system should not paraphrase that system's errors. */}
      <p className="failure-why">{error.message}</p>
      <button type="button" className="retry" onClick={onRetry} disabled={retrying}>
        {retrying ? 'Retrying…' : 'Try again'}
      </button>
    </div>
  );
}
