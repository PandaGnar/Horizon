const s = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

export const Icon = {
  inbox: () => <svg viewBox="0 0 16 16" {...s}><path d="M2 9.5h3l1 2h4l1-2h3" /><path d="M3.5 3.5h9L14 9.5v3H2v-3z" /></svg>,
  forecast: () => <svg viewBox="0 0 16 16" {...s}><rect x="2" y="3" width="12" height="11" rx="2" /><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" /></svg>,
  flag: () => <svg viewBox="0 0 16 16" {...s}><path d="M3.5 14V2.5M3.5 2.5h8l-1.5 3 1.5 3h-8" /></svg>,
  review: () => <svg viewBox="0 0 16 16" {...s}><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M12 1.5v3h-3" /></svg>,
  repeat: () => <svg viewBox="0 0 16 16" {...s}><path d="M2.5 7V6a2 2 0 0 1 2-2h8.5M11 2l2 2-2 2" /><path d="M13.5 9v1a2 2 0 0 1-2 2H3M5 14l-2-2 2-2" /></svg>,
  search: () => <svg viewBox="0 0 16 16" {...s}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></svg>,
  plus: () => <svg viewBox="0 0 16 16" {...s} strokeWidth={1.6}><path d="M8 3v10M3 8h10" /></svg>,
  chevron: () => <svg viewBox="0 0 16 16" {...s} strokeWidth={1.8}><path d="M4 6l4 4 4-4" /></svg>,
  back: () => <svg viewBox="0 0 16 16" {...s} strokeWidth={1.8}><path d="M10 3L5 8l5 5" /></svg>,
  menu: () => <svg viewBox="0 0 16 16" {...s}><path d="M2.5 4h11M2.5 8h11M2.5 12h11" /></svg>,
  more: () => <svg viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>,
  info: () => <svg viewBox="0 0 16 16" {...s}><circle cx="8" cy="8" r="6" /><path d="M8 7.2v3.6M8 5.2v.1" /></svg>,
  folder: () => <svg viewBox="0 0 16 16" {...s}><path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" /></svg>,
  logo: () => (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="7" fill="#14213D" />
      <rect x="7" y="14.5" width="18" height="3" rx="1.5" fill="#3D5A80" />
      <rect x="7" y="14.5" width="11" height="3" rx="1.5" fill="#C9D6E8" />
      <circle cx="22" cy="16" r="4" fill="#D9822B" />
    </svg>
  ),
};
