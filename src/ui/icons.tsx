import { memo, type ReactNode } from "react";

export type IconName =
  | "archive"
  | "back"
  | "check"
  | "chevronDown"
  | "chevronLeft"
  | "chevronRight"
  | "chevronUp"
  | "cloud"
  | "copy"
  | "download"
  | "eye"
  | "eyeOff"
  | "image"
  | "layers"
  | "lock"
  | "maximize"
  | "minimize"
  | "minus"
  | "more"
  | "monitor"
  | "pause"
  | "pencil"
  | "play"
  | "plus"
  | "refresh"
  | "search"
  | "settings"
  | "thumbDown"
  | "thumbUp"
  | "timer"
  | "trash"
  | "trophy"
  | "undo"
  | "upload"
  | "users"
  | "video"
  | "volume"
  | "restart"
  | "x";

const PATHS: Record<IconName, ReactNode> = {
  video: (
    <>
      <rect x="3" y="5" width="12" height="14" rx="2" />
      <path d="M15 10l6-3v10l-6-3z" />
    </>
  ),
  volume: <path d="M4 9h4l5-4v14l-5-4H4zM16.5 9a4 4 0 010 6M19 6.5a7.5 7.5 0 010 11" />,
  restart: <path d="M6 5v14M19 5l-10 7 10 7z" />,
  archive: (
    <>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" />
    </>
  ),
  back: <path d="M15 18l-6-6 6-6" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="19" cy="12" r="1.6" />
    </>
  ),
  check: <path d="M4 12l5 5L20 6" />,
  chevronLeft: <path d="M15 18l-6-6 6-6" />,
  chevronRight: <path d="M9 6l6 6-6 6" />,
  chevronUp: <path d="M6 15l6-6 6 6" />,
  chevronDown: <path d="M6 9l6 6 6-6" />,
  cloud: <path d="M6 19a5 5 0 0 1-1-9.9 7 7 0 0 1 13.5 1A4.5 4.5 0 0 1 18 19Z" />,
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="1.5" />
      <path d="M5 15V5h10" />
    </>
  ),
  download: <path d="M12 3v12M7 11l5 5 5-5M4 21h16" />,
  eye: (
    <>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M3 3l18 18" />
      <path d="M10.6 5.2A10.9 10.9 0 0112 5c6.4 0 10 7 10 7a17.6 17.6 0 01-3.2 4.1M6.3 6.4A17.4 17.4 0 002 12s3.6 7 10 7a10.6 10.6 0 004.3-.9" />
    </>
  ),
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9" r="1.5" />
      <path d="M21 16l-5-5-9 9" />
    </>
  ),
  layers: (
    <>
      <path d="M11 2.7a2.2 2.2 0 0 1 2 0l8 4a.9.9 0 0 1 0 1.6l-8 4a2.2 2.2 0 0 1-2 0l-8-4a.9.9 0 0 1 0-1.6z" />
      <path d="m2.5 12 8.5 4.25a2.2 2.2 0 0 0 2 0L21.5 12M2.5 16.5l8.5 4.25a2.2 2.2 0 0 0 2 0l8.5-4.25" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 118 0v4" />
    </>
  ),
  maximize: <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />,
  minimize: <path d="M9 3v6H3M15 3v6h6M9 21v-6H3M15 21v-6h6" />,
  minus: <path d="M5 12h14" />,
  monitor: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </>
  ),
  pause: (
    <>
      <rect x="7" y="5" width="3.5" height="14" rx="1" />
      <rect x="13.5" y="5" width="3.5" height="14" rx="1" />
    </>
  ),
  pencil: <path d="M15 5l4 4M3 21l5-1L20.5 7.5a2.83 2.83 0 0 0-4-4L4 16z" />,
  play: <path d="M8 5l11 7-11 7V5z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  refresh: (
    <>
      <path d="M20 11a8 8 0 10-2.3 5.7" />
      <path d="M20 5v6h-6" />
    </>
  ),
  timer: (
    <>
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2.5 2M9 2h6" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-2.9 1.2V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-2.9-1.2l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00-1.2-2.9H3a2 2 0 110-4h.1a1.7 1.7 0 001.2-2.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 002.9-1.2V3a2 2 0 114 0v.1a1.7 1.7 0 002.9 1.2l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 001.2 2.9H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z" />
    </>
  ),
  thumbDown: (
    <>
      <path d="M17 13V4h3v9h-3z" />
      <path d="M17 13l-4 8a2 2 0 01-3-1.7V14H5a2 2 0 01-2-2.3l1-6A2 2 0 016 4h11" />
    </>
  ),
  thumbUp: (
    <>
      <path d="M7 11v9H4v-9h3z" />
      <path d="M7 11l4-8a2 2 0 013 1.7V10h5a2 2 0 012 2.3l-1 6a2 2 0 01-2 1.7H7" />
    </>
  ),
  trash: <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6" />,
  trophy: (
    <>
      <path d="M8 4h8v4a4 4 0 01-8 0V4z" />
      <path d="M8 6H4v1a4 4 0 004 4M16 6h4v1a4 4 0 01-4 4M12 12v6M8 21h8" />
    </>
  ),
  undo: <path d="M9 7L4 12l5 5M4 12h9a6 6 0 016 6" />,
  upload: <path d="M12 16V4M7 9l5-5 5 5M4 21h16" />,
  users: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0113 0M16 4.6a3.5 3.5 0 010 6.8M18 20a6.5 6.5 0 00-2-4.7" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6L6 18" />,
};

/** MeowQuiz mark: a question mark whose hook is a cat head (single colour, follows currentColor). */
export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <svg
      className="brand-cat"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M20.48 27.78A11.93 11.93 0 1 1 41.77 31.54C39.24 35.16 32.00 37.07 32.00 40.60"
        fill="none"
        stroke="currentColor"
        strokeWidth="10.16"
        strokeLinecap="round"
      />
      <path
        d="M19.24 4.27L16.88 22.77L20.25 22.62L30.96 12.81L27.11 10.26ZM44.76 4.27L47.12 22.77L43.75 22.62L33.04 12.81L36.89 10.26Z"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="3.53"
        strokeLinejoin="round"
      />
      <circle cx="32.00" cy="56.02" r="5.48" fill="currentColor" />
    </svg>
  );
}

export const Icon = memo(function Icon({
  name,
  size = 20,
  label,
}: {
  name: IconName;
  size?: number;
  label?: string;
}) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
});
