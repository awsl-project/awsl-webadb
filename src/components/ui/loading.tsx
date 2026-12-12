import { LoaderCircle } from "lucide-react";

export function Spinner() {
  return <LoaderCircle className="ui-spinner size-4" aria-hidden="true" />;
}

export function Loading({ label, layout }: {
  label: string;
  layout?: "apps" | "files" | "startup";
}) {
  return (
    <div className="loading-state" data-layout={layout} role="status">
      {layout === "startup" && <img src="/pwa-icon.svg" alt="" width="52" height="52" />}
      <span className="loading-label"><Spinner />{label}</span>
      {(layout === "files" || layout === "apps") && (
        <div className="loading-preview" aria-hidden="true">
          {Array.from({ length: layout === "files" ? 4 : 12 }, (_, i) => <i key={i} />)}
        </div>
      )}
    </div>
  );
}
