import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import { basename } from 'node:path';

// Test-only preload: the install helper does not sit out its delay between
// attempts. The delays themselves are checked where `wait` is handed in.
if (basename(process.argv[1] ?? '') === 'install-dependencies.mjs') {
	const real = timers.setTimeout;
	timers.setTimeout = (_delay, ...rest) => real(0, ...rest);
	syncBuiltinESMExports();
}
