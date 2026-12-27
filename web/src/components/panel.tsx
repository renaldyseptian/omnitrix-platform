import type { ReactNode } from "react";

export function Panel({
  title,
  meta,
  actions,
  children,
  flush = false,
  className,
}: {
  title?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
  className?: string;
}) {
  return (
    <section className={className ? `panel ${className}` : "panel"}>
      {title || meta || actions ? (
        <div className="panel-head">
          {typeof title === "string" ? <h2>{title}</h2> : title}
          {meta ? <span className="meta mono">{meta}</span> : null}
          <div className="spacer" />
          {actions}
        </div>
      ) : null}
      {flush ? children : <div className="panel-body">{children}</div>}
    </section>
  );
}
