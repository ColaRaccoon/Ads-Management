import type { ReactNode } from "react";

export function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <label className="field" title={help}>
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}
