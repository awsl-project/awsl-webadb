import type { ReactNode } from "react";

export function Empty({ icon, title, description, children }: {
  icon: ReactNode;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="feature-empty" data-slot="empty">
      {icon}
      <strong>{title}</strong>
      <p>{description}</p>
      {children}
    </div>
  );
}
