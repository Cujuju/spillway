/** Screenshots of the demo app, captured by `pnpm site:plates` into site/public/plates/<name>.webp. */

export interface Plate {
  /** Sidebar page. */
  page: string;
  /** Activity view tab. */
  tab?: string;
  /** Clicked once the page is open. */
  select?: string;
  /** Scrolled to the top of the window. */
  scrollTo?: string;
}

export const PLATES = {
  dashboard: { page: 'Dashboard' },
  overview: { page: 'Activity', tab: 'Overview' },
  plans: { page: 'Activity', tab: 'Plans' },
  waste: { page: 'Activity', tab: 'Waste' },
  totals: { page: 'Activity', tab: 'Totals' },
  requests: { page: 'Activity', tab: 'Requests' },
  traces: { page: 'Activity', tab: 'Traces', select: '.trace-node' },
  drift: { page: 'Activity', tab: 'Drift', scrollTo: '.drift-rail' },
  thinking: { page: 'Activity', tab: 'Thinking' },
  providers: { page: 'Providers' },
  proxy: { page: 'Proxy' },
} as const satisfies Record<string, Plate>;

/** The iPhone page, captured from the companion UI rather than the desktop window. */
export const PHONE_PLATE = 'phone';

export type PlateName = keyof typeof PLATES | typeof PHONE_PLATE;
