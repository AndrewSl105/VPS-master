import type { SVGProps } from "react";
import { LOGO_PATH, LOGO_VIEWBOX } from "./logoPath";

/** 16×16 line icons, 1.25px stroke, currentColor. */
const PATHS = {
  server: <path d="M2 2.5h12V7H2zM2 9h12v4.5H2zM4.5 4.75h1M4.5 11.25h1M9 4.75h2.5M9 11.25h2.5" />,
  folder: <path d="M1.5 3.5h5l1.5 2h6.5v8h-13z" />,
  layers: <path d="M8 1.5l6.5 3.5L8 8.5 1.5 5zM1.5 8.5L8 12l6.5-3.5M1.5 11.5L8 15l6.5-3.5" />,
  box: (
    <>
      <rect x="2" y="2" width="12" height="12" />
      <path d="M2 6h12" />
    </>
  ),
  image: (
    <>
      <rect x="1.5" y="2.5" width="13" height="11" />
      <path d="M2 12l4-4 3 3 2-2 3 3" />
    </>
  ),
  database: (
    <>
      <ellipse cx="8" cy="3.5" rx="5.5" ry="2" />
      <path d="M2.5 3.5v9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2v-9" />
    </>
  ),
  network: (
    <>
      <circle cx="8" cy="3" r="1.8" />
      <circle cx="3" cy="13" r="1.8" />
      <circle cx="13" cy="13" r="1.8" />
      <path d="M7 4.6L4 11.4M9 4.6l3 6.8M4.8 13h6.4" />
    </>
  ),
  pie: (
    <>
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 1.5V8h6.5" />
    </>
  ),
  activity: <path d="M1 9h3l2-5 3 9 2-6 1 2h3" />,
  broom: <path d="M2 4h12M6 4V2h4v2M3.5 4l1 10h7l1-10" />,
  git: (
    <>
      <circle cx="4" cy="3" r="1.8" />
      <circle cx="4" cy="13" r="1.8" />
      <circle cx="12" cy="5" r="1.8" />
      <path d="M4 4.8v6.4M12 6.8c0 3-8 2-8 4.4" />
    </>
  ),
  globe: (
    <>
      <circle cx="8" cy="8" r="6.5" />
      <path d="M1.5 8h13M8 1.5c-3 3.5-3 9.5 0 13M8 1.5c3 3.5 3 9.5 0 13" />
    </>
  ),
  shield: <path d="M8 1.5l5.5 2v4.5c0 3.5-2.5 5.5-5.5 6.5-3-1-5.5-3-5.5-6.5V3.5z" />,
  list: <path d="M5 3.5h9M5 8h9M5 12.5h9M2 3.5h.5M2 8h.5M2 12.5h.5" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </>
  ),
  plus: <path d="M8 2.5v11M2.5 8h11" />,
  check: <path d="M3 8.5l3 3L13 4.5" />,
  x: <path d="M4 4l8 8M12 4l-8 8" />,
  clock: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.5V8l2.5 1.5" />
    </>
  ),
  half: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 2a6 6 0 0 1 0 12z" fill="currentColor" />
    </>
  ),
  square: <rect x="4.5" y="4.5" width="7" height="7" fill="currentColor" />,
  alert: <path d="M8 1.5l6.5 12h-13zM8 6v3.5M8 11.5v.5" />,
  chevronDown: <path d="M4 6l4 4 4-4" />,
  chevronLeft: <path d="M10 3L5 8l5 5" />,
  chevronRight: <path d="M6 3l5 5-5 5" />,
  menu: <path d="M2 4h12M2 8h12M2 12h12" />,
  logout: <path d="M6 2.5H2.5v11H6M10 5l3 3-3 3M13 8H6" />,
  branch: (
    <>
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="5.5" r="1.5" />
      <path d="M4.5 5v6M11.5 7c0 2.5-7 1.5-7 4" />
    </>
  ),
  rocket: <path d="M9.5 2.5c2-1 4-1 4-1s0 2-1 4L8 10 6 8zM6 8l-3 .5L2 10l3 1M8 10l-.5 3L6 14l-1-3" />,
  settings: <path d="M2 4.5h6M12 4.5h2M2 11.5h2M8 11.5h6M8 2.5h4v4H8zM4 9.5h4v4H4z" />,
  home: <path d="M2 7.5L8 2l6 5.5V14H2zM6.5 14v-4h3v4" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" />
      <path d="M10.5 5.5v-3h-8v8h3" />
    </>
  ),
  eye: (
    <>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  eyeOff: <path d="M2 2l12 12M6.6 3.7A6.8 6.8 0 0 1 8 3.5C12 3.5 14.5 8 14.5 8a12 12 0 0 1-1.8 2.4M4.1 5.1A11.6 11.6 0 0 0 1.5 8S4 12.5 8 12.5a6.4 6.4 0 0 0 3-.8M6.6 6.6a2 2 0 0 0 2.8 2.8" />,
  more: (
    <>
      <circle cx="3.5" cy="8" r="0.6" fill="currentColor" />
      <circle cx="8" cy="8" r="0.6" fill="currentColor" />
      <circle cx="12.5" cy="8" r="0.6" fill="currentColor" />
    </>
  ),
  refresh: <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3.5H10" />,
  fingerprint: (
    <path d="M3.5 6.5a4.5 4.5 0 0 1 9 0v1.5M2.5 10.5c.7-1 1-2.2 1-3.5M8 7v1.5c0 2.2-.8 4.2-2.2 5.5M10.5 9.5c0 1.6-.4 3.1-1.1 4.5M5.5 6.5a2.5 2.5 0 0 1 5 0" />
  ),
  play: <path d="M4.5 2.5v11l9-5.5z" />,
  stop: <rect x="3.5" y="3.5" width="9" height="9" />,
  undo: <path d="M3 6.5h7a3.5 3.5 0 0 1 0 7H6M6 3.5l-3 3 3 3" />,
  external: <path d="M9 2.5h4.5V7M13.5 2.5L7 9M11.5 9.5v4h-9v-9h4" />,
  key: (
    <>
      <circle cx="5" cy="11" r="2.5" />
      <path d="M6.8 9.2l6.7-6.7M11 5l2 2M9.5 6.5l1.5 1.5" />
    </>
  ),
  trash: <path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v5M9.2 6.5v5" />,
  webhook: (
    <>
      <circle cx="4" cy="11.5" r="2" />
      <circle cx="12" cy="11.5" r="2" />
      <circle cx="8" cy="4" r="2" />
      <path d="M7 5.8L4.9 9.7M9 5.8l2.1 3.9M6 11.5h4" />
    </>
  ),
  terminal: (
    <>
      <rect x="1.5" y="2.5" width="13" height="11" />
      <path d="M4 6l2.5 2L4 10M8 10.5h4" />
    </>
  ),
  file: <path d="M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3" />,
  upload: <path d="M8 11V2.5M4.5 6L8 2.5 11.5 6M2.5 11v2.5h11V11" />,
  download: <path d="M8 2.5V11M4.5 7.5L8 11l3.5-3.5M2.5 11v2.5h11V11" />,
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, ...rest }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="square"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {PATHS[name]}
    </svg>
  );
}

export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox={LOGO_VIEWBOX} aria-hidden="true">
      <path fill="var(--fg)" fillRule="evenodd" d={LOGO_PATH} />
    </svg>
  );
}
