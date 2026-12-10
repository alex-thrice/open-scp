import { performance } from 'node:perf_hooks';

function percentile(sorted, fraction) {
  return Math.round(sorted[Math.ceil(sorted.length * fraction) - 1]);
}

const failures = (operation, index, error) =>
  new Error(operation + ' corporate session #' + (index + 1) + ' failed', { cause: error });

export async function measureEnterpriseLoad({ open, close, total = 12, concurrency = 3 }) {
  if (
    !Number.isInteger(total) ||
    total < 1 ||
    total > 50 ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > Math.min(total, 10)
  ) {
    throw new RangeError('Enterprise load requires 1–50 samples and at most 10 parallel sessions');
  }

  let next = 0;
  const samples = [];
  const errors = [];
  const worker = async () => {
    while (next < total && errors.length === 0) {
      const index = next++;
      const started = performance.now();
      let session;
      try {
        session = await open(index);
      } catch (error) {
        errors.push(failures('Opening', index, error));
        continue;
      }

      samples.push(performance.now() - started);
      try {
        await close(session);
      } catch (first) {
        try {
          await close(session);
        } catch (second) {
          errors.push(failures('Closing', index, new AggregateError([first, second])));
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
  if (errors.length) throw new AggregateError(errors, 'Enterprise load scenario failed');
  samples.sort((left, right) => left - right);
  return {
    total,
    concurrency,
    p50Ms: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
    maxMs: percentile(samples, 1),
  };
}
