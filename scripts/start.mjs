// Container entry point: `node scripts/start.mjs` (the Dockerfile CMD). Same as `node build`, after
// one fix-up: every environment variable whose value is the EMPTY STRING is removed first.
//
// Why: deployment UIs pass a blank field as '' rather than leaving the variable unset — Unraid's
// dockerMan, Portainer, TrueNAS app forms — and so does the compose idiom `ORIGIN: ${ORIGIN:-}`
// when .env doesn't set it. adapter-node validates ORIGIN at import time and THROWS on '' (a
// crash loop before a single log line from us; measured 2026-09-26 on every tag back to 0.4.6).
// Our own config.ts already treats '' like unset for every variable it reads, so scrubbing empties
// globally makes "blank" mean "default" everywhere, whichever tool wrote the environment.
for (const [key, value] of Object.entries(process.env)) {
	if (value === '') delete process.env[key];
}

// File operations run on Node's thread pool: 4 threads unless this says otherwise, and it has to be
// said before the first of them runs, which is why it is here and not in the server's own code.
// With 4, a library scan could read one file at a time without making a viewer's request wait. With
// 16 it reads 8 at once (the scan takes half, indexer.ts `scanReadAhead`) and leaves more threads
// free for requests than before: measured on a library on a NAS, the first index took a third of
// the time. A value set in the environment wins.
process.env.UV_THREADPOOL_SIZE ??= '16';

await import('../build/index.js');
