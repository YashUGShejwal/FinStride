/** "Where do I get this file?" portal links shown under every importer's drop zone. */

import { ExternalLink } from "lucide-react";

export type HelperLink = { label: string; url: string };

export function HelperLinkPill({ label, url }: HelperLink) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-full border border-glass-border bg-white/[0.03] text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors"
    >
      {label} <ExternalLink className="size-3" />
    </a>
  );
}

/** Heading + wrapped row of HelperLinkPills. */
export function HelperLinks({ heading, links }: { heading: string; links: HelperLink[] }) {
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] text-muted-foreground">{heading}</p>
      <div className="flex flex-wrap gap-1.5">
        {links.map((l) => (
          <HelperLinkPill key={l.url} {...l} />
        ))}
      </div>
    </div>
  );
}
