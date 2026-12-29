import { Link, useLocation } from "react-router";
import { GLOBAL_NAV_ITEMS } from "../../layout/nav";
import { buttonClass } from "../../ui/Button";
import { EmptyState } from "../../ui/Feedback";

export function PlaceholderPage() {
  const { pathname } = useLocation();
  const item = GLOBAL_NAV_ITEMS.find((i) => pathname === i.to || pathname.startsWith(`${i.to}/`));
  if (!item) return <NotFoundPage />;
  return (
    <>
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">{item.label}</h1>
      <div className="mt-8">
        <EmptyState
          title={`${item.label} becomes functional in Phase ${item.phase}.`}
          action={
            <Link to="/" className={buttonClass("secondary")}>
              Back to overview
            </Link>
          }
        />
      </div>
    </>
  );
}

/** A project tab that ships in a later phase. */
export function ProjectTabPlaceholder({ label, phase }: { label: string; phase: number }) {
  return <EmptyState title={`${label} for this project arrives in Phase ${phase}.`} />;
}

export function NotFoundPage() {
  return (
    <>
      <h1 className="text-[40px] leading-tight font-semibold tracking-[-0.02em]">Not found</h1>
      <div className="mt-8">
        <EmptyState
          title="There is no page at this address."
          action={
            <Link to="/" className={buttonClass("primary")}>
              Go to overview
            </Link>
          }
        />
      </div>
    </>
  );
}
