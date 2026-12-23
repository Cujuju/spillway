/** Normalized SVG path. Keep empty buckets on the time axis without interpolating missing observations. */
export function trendLine(values: readonly (number | null)[]): string {
  const samples = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (samples.length < 2) return '';
  const low = Math.min(...samples);
  const range = Math.max(...samples) - low;
  const size = 100;
  const inset = 5; // Keep stroke ends inside the viewport.
  let drawing = false;
  let path = '';
  for (const [i, v] of values.entries()) {
    if (v === null || !Number.isFinite(v)) {
      drawing = false;
      continue;
    }
    const x = size * i / (values.length - 1);
    const y = range ? inset + (size - 2 * inset) * (1 - (v - low) / range) : size / 2;
    path += (drawing ? 'L' : 'M') + Math.round(x) + ' ' + Math.round(y);
    drawing = true;
  }
  return path.includes('L') ? path : '';
}
