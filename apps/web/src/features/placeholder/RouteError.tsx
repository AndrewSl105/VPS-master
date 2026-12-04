import { isRouteErrorResponse, Link, useRouteError } from "react-router";
import { isChunkLoadError } from "../../lib/lazy";
import { Button, buttonClass } from "../../ui/Button";
import { Logo } from "../../ui/Icon";

/** Route-level error screen (replaces React Router's default developer message). */
export function RouteError() {
  const error = useRouteError();
  const updated = isChunkLoadError(error);
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  const detail = isRouteErrorResponse(error) ? `${error.status} ${error.statusText}` : error instanceof Error ? error.message : String(error);

  return (
    <div className="flex min-h-screen flex-col bg-subtle">
      <header className="flex h-16 items-center gap-2.5 border-b-[1.5px] border-line bg-bg px-5 text-base font-semibold">
        <Logo /> panel
      </header>
      <main className="flex flex-1 items-start justify-center px-4 py-16">
        <div className="w-full max-w-[520px] border-strong bg-bg p-8 shadow-hard">
          <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.02em]">
            {updated ? "The panel was updated" : notFound ? "Page not found" : "Something went wrong"}
          </h1>
          <p className="mt-3 text-muted">
            {updated
              ? "This tab is still running the previous version. Reload to continue — nothing was lost."
              : notFound
                ? "There is no page at this address."
                : "This page hit an unexpected error. Reloading usually helps; if it keeps happening, check the panel logs (docker logs panel)."}
          </p>
          {!updated && !notFound && <pre className="mt-4 max-h-40 overflow-auto border border-line-soft bg-subtle p-3 font-mono text-xs whitespace-pre-wrap">{detail}</pre>}
          <div className="mt-6 flex gap-2">
            <Button variant="primary" icon="refresh" onClick={() => window.location.reload()}>
              Reload
            </Button>
            <Link to="/" className={buttonClass("secondary")} reloadDocument>
              Go to overview
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}
