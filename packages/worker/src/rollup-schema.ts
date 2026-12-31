/** Histogram bucket upper bounds (ms) shared by the rollup table and the queries that read it. The last is open-ended. */
export const BUCKETS = [5, 10, 25, 50, 75, 100, 150, 250, 500, 1000, 2500, 5000, Infinity] as const;
export const MS_COLS = BUCKETS.map((_, i) => `m${i}`);
export const DB_COLS = BUCKETS.map((_, i) => `d${i}`);
export const ROLLUP_COLUMNS = [...MS_COLS, ...DB_COLS];
