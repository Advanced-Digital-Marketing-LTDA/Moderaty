import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import '../src/lib/server/testarbitraries';
import { runBrowserProcess } from './browser-process.mjs';
import { temporaryFolders } from './test-fixtures/run-script.mjs';

const folder = temporaryFolders('browser-process');
const textArb = fc.string({ unit: 'binary', maxLength: 2000 }).map((text) => Buffer.from(text, 'utf8').toString('utf8'));

/** Writes both texts a few bytes at a time, so characters are split, then ends as told. */
const SPEAKER = `
const [stdout, stderr, step, ending] = JSON.parse(process.argv[1]);
const send = (stream, text) => { const bytes = Buffer.from(text); for (let i = 0; i < bytes.length; i += step) stream.write(bytes.subarray(i, i + step)); };
send(process.stdout, stdout); send(process.stderr, stderr);
if (typeof ending === 'number') process.exitCode = ending;
else process.stdout.write('', () => process.stderr.write('', () => process.kill(process.pid, ending)));`;

test('everything a process prints and the way it ends are reported', async () => {
	await fc.assert(
		fc.asyncProperty(textArb, textArb, fc.integer({ min: 1, max: 4000 }), fc.oneof(fc.integer({ min: 0, max: 255 }), fc.constantFrom('SIGKILL', 'SIGTERM')), async (stdout, stderr, step, ending) => {
			const result = await runBrowserProcess(process.execPath, ['-e', SPEAKER, JSON.stringify([stdout, stderr, step, ending])], { timeoutMs: 20_000 });
			const ended = typeof ending === 'number' ? { status: ending, signal: null } : { status: null, signal: ending };
			expect(result).toEqual({ stdout, stderr, error: undefined, ...ended });
		}),
		{ numRuns: 100 }
	);
}, 60_000);

test('an executable that is missing is an error and not a pass', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z]{1,12}$/), async (name) => {
			const result = await runBrowserProcess(join(folder(), name), [], { timeoutMs: 20_000 });
			expect(result.error.code).toBe('ENOENT');
			expect(result.status).not.toBe(0);
		}),
		{ numRuns: 100 }
	);
});

/** Starts the rest of the family, notes its own id, then waits; a stubborn one ignores the request to stop. */
const MEMBER = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const [folder, ...family] = process.argv.slice(2);
if (family[0] === 'stubborn') process.on('SIGTERM', () => {});
else process.on('SIGTERM', () => { writeFileSync(folder + '/stopped-' + family.length, ''); process.exit(0); });
if (family.length > 1) spawn(process.execPath, [process.argv[1], folder, ...family.slice(1)], { stdio: 'ignore' });
writeFileSync(folder + '/pid-' + family.length, String(process.pid));
setInterval(() => {}, 1000);`;

const alive = (pid) => {
	try {
		// A process that ended but was not collected yet still has an id; its state says so.
		return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
	} catch {
		return false;
	}
};

test('on a timeout every process of the family stops, asked first and forced when it refuses', async () => {
	// Without /proc every process would read as stopped.
	expect(existsSync('/proc/self/status'), 'this test needs Linux /proc').toBe(true);
	await fc.assert(
		fc.asyncProperty(fc.array(fc.constantFrom('willing', 'stubborn'), { minLength: 1, maxLength: 3 }), async (family) => {
			const directory = folder();
			const script = join(directory, 'member.mjs');
			writeFileSync(script, MEMBER);
			const result = await runBrowserProcess(process.execPath, [script, directory, ...family], { timeoutMs: 1500 });
			const files = readdirSync(directory);
			const pids = files.filter((file) => file.startsWith('pid-')).map((file) => Number(readFileSync(join(directory, file), 'utf8')));
			try {
				expect(result.error.code).toBe('ETIMEDOUT');
				expect(pids).toHaveLength(family.length);
				await expect.poll(() => pids.filter(alive), { timeout: 1000 }).toEqual([]);
				expect(files.filter((file) => file.startsWith('stopped-')).sort()).toEqual(
					family.flatMap((kind, index) => (kind === 'willing' ? [`stopped-${family.length - index}`] : [])).sort()
				);
			} finally {
				for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL');
			}
		}),
		{ numRuns: 100 }
	);
}, 540_000);
