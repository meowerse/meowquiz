import { useMemo } from "react";
import { encodeQr } from "./qr";

/** One SVG path for all dark modules; light quiet zone from the `bg` rect. Decorative text lives in `label`. */
export function QrCode({ text, label }: { text: string; label: string }) {
  const modules = useMemo(() => encodeQr(text), [text]);
  const quiet = 4;
  const size = modules.length + quiet * 2;
  const path = modules
    .flatMap((row, r) => row.map((dark, c) => (dark ? `M${c + quiet} ${r + quiet}h1v1h-1z` : "")))
    .join("");
  return (
    <svg
      className="qr"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect className="qr-bg" width={size} height={size} />
      <path className="qr-fg" d={path} />
    </svg>
  );
}
