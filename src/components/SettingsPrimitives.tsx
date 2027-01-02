import { cn } from "@/lib/cn";

/** On a phone no last line holds a single word. Typed text is left out: its words would jump while typing. */
export const NO_LONE_WORD = "max-md:text-pretty max-md:[&_textarea:not(:placeholder-shown)]:text-wrap";

/** The finger area counts from inside the 1 px border: 26 + 2 x 9 = 44 px. */
export const ROW_BUTTON = "relative inline-flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-[3px] [corner-shape:bevel] border border-hairline/40 px-2 text-[12px] font-normal text-ink-secondary not-disabled:hover:bg-raised-hover focus-visible:bg-raised-hover disabled:opacity-50 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-y-[9px] [@media(pointer:coarse)]:after:inset-x-0";

export function Card({
  title,
  subtitle,
  children,
}: {
  title?: string;
  subtitle?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="rounded-xl bg-card p-4">
      {title && <div className="text-[15px] font-medium text-ink">{title}</div>}
      {subtitle && (
        <div className={cn("text-[13px] leading-relaxed text-ink-secondary", title && "mt-0.5")}>{subtitle}</div>
      )}
      {children && <div className={title || subtitle ? "mt-4" : undefined}>{children}</div>}
    </div>
  );
}

/** The one empty or waiting state for a settings surface; the text says which. */
export function EmptyState({ children }: { children: React.ReactNode }) {
  return <div data-empty-state="" className="py-5 text-center text-[13px] leading-relaxed text-ink-secondary">{children}</div>;
}

/** A section header + body sharing one surface with its siblings, instead of a nested Card. */
export function Section({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div>
      <div className="text-[13px] font-medium text-ink">{title}</div>
      {subtitle && <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{subtitle}</div>}
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

