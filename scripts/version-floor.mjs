/** Parse an exact `major.minor.patch` version; anything else is a malformed lockfile entry. */
function parseVersion(version) {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
	if (!match) throw new Error(`Lockfile version is not an exact major.minor.patch: ${JSON.stringify(version)}`);
	return match.slice(1).map(Number);
}

/** True when `version` is at or above `floor`, compared numerically per segment. */
export function atLeast(version, floor) {
	const [a, b] = [parseVersion(version), parseVersion(floor)];
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return true;
}
