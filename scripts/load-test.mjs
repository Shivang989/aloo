import http from "http";

const TARGET = process.env.LOAD_TEST_URL || "http://127.0.0.1:3000/livez";
const TOTAL = Number(process.env.LOAD_TEST_REQUESTS || 100);
const CONCURRENCY = Number(process.env.LOAD_TEST_CONCURRENCY || 10);

function sendOne(url) {
  const start = performance.now();
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      res.on("end", () => {
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 400,
          status: res.statusCode || 0,
          ms: performance.now() - start,
        });
      });
    });
    req.on("error", () => {
      resolve({ ok: false, status: 0, ms: performance.now() - start });
    });
    req.setTimeout(5000, () => {
      req.destroy();
      resolve({ ok: false, status: 0, ms: performance.now() - start });
    });
  });
}

async function main() {
  let completed = 0;
  let okCount = 0;
  const latencies = [];
  const startedAt = performance.now();

  async function worker() {
    while (completed < TOTAL) {
      completed += 1;
      const res = await sendOne(TARGET);
      if (res.ok) okCount += 1;
      latencies.push(res.ms);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] || 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;
  const p99 = latencies[Math.floor(latencies.length * 0.99)] || 0;
  const totalMs = performance.now() - startedAt;

  console.log(
    JSON.stringify(
      {
        target: TARGET,
        requests: latencies.length,
        ok: okCount,
        errors: latencies.length - okCount,
        rps: Number(((latencies.length / totalMs) * 1000).toFixed(2)),
        p50Ms: Number(p50.toFixed(2)),
        p95Ms: Number(p95.toFixed(2)),
        p99Ms: Number(p99.toFixed(2)),
      },
      null,
      2
    )
  );
}

main();
