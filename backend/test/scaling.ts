// Inputs and timing for the linear-time tests: each bounds a ratio of these medians, never a
// wall-clock ceiling a slow or loaded machine trips at linear work.

/** `unit` repeated to exactly `size` characters, then `suffix`. */
export const fill = (unit: string, size: number, suffix = ""): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size) + suffix;

/** The median of five interleaved timings of `work` on `small` and on `large`, in ms: a stall hits
 *  one run, which the median drops, and a load that slows both sizes leaves their ratio alone. */
export function medianTimes(small: string, large: string, work: (text: string) => unknown): [number, number] {
  const times: [number[], number[]] = [[], []];
  for (let run = 0; run < 5; run += 1) {
    for (const [index, input] of [small, large].entries()) {
      const started = performance.now();
      work(input);
      times[index]!.push(performance.now() - started);
    }
  }
  return times.map((runs) => runs.toSorted((left, right) => left - right)[2]!) as [number, number];
}
