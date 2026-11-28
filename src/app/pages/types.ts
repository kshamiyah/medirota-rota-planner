export const PAGE_IDS = ['overview', 'sessions', 'fairer', 'settings', 'import', 'shifts', 'places', 'staffing', 'people', 'rules', 'setup', 'swaps', 'locum', 'swapSettings'] as const;
export type Page = typeof PAGE_IDS[number];
