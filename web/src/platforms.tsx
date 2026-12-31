import { useId } from "react";
import type { Platform } from "./api.ts";
import { platformMark } from "./marks.ts";

/**
 * Each chat app's own app icon (web/src/marks.ts), so people find theirs at a glance.
 * A Platform without a mark fails the typecheck at platformMark.
 */
export function PlatformIcon({ platform, size = 28 }: { platform: Platform; size?: number }) {
  // React's ids carry colons, which are not safe inside url(#…).
  const instance = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const svg = platformMark(platform, instance).replace(
    "<svg ",
    `<svg width="${size}" height="${size}" aria-hidden="true" `,
  );
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0"
      style={{ width: size, height: size }}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: our own constant SVG markup
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
