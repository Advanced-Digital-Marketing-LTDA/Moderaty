// Rules about settings and data files: CI workflows, the Dockerfile and its runbook, locked versions and the
// labelled feedback comments. `npm run check` runs this; every rule that does not hold is listed and it exits 1.
import { existsSync, readFileSync } from 'node:fs';

import { config as netlifyCron } from '../netlify/functions/cron.mjs';
import { FEEDBACK_CATEGORIES } from '../src/lib/server/feedbackPrompt.js';
import { concealEvidence, redactAbuse } from '../src/lib/server/feedbackSanitize.js';
import { FEEDBACK_CORPUS } from './feedback-corpus.mjs';
import { atLeast } from './version-floor.mjs';

const url = (path) => new URL(`../${path}`, import.meta.url);
const read = (path) => readFileSync(url(path), 'utf8');
const problems = [];
const must = (holds, rule) => {
	if (!holds) problems.push(rule);
};
const workflowText = (name) => read(`.github/workflows/${name}`);

function checkChecksWorkflow(checks) {
	for (const event of ['push', 'pull_request']) {
		const list = new RegExp(`^  ${event}:\\n    branches: \\[([^\\]\\n]+)\\]$`, 'm').exec(checks)?.[1];
		const branches = list?.split(',').map((branch) => branch.trim().replace(/^['"]|['"]$/g, '')) ?? [];
		for (const branch of ['dev', 'main']) must(branches.includes(branch), `checks.yml runs on ${event} to ${branch}`);
	}
	const installs = [...checks.matchAll(/^\s+- run: (npm ci[^\n]*)$/gm)].map((match) => match[1]);
	must(installs.length === 3 && installs.every((install) => install === 'npm ci --ignore-scripts'), 'checks.yml installs dependencies three times, each with npm ci --ignore-scripts');
	for (const command of ['npm run check', 'npm run check:e2e', 'node node_modules/playwright/cli.js install --with-deps chromium', 'npm run test:e2e']) {
		must(checks.includes(`run: ${command}\n`), `checks.yml runs "${command}"`);
	}
	must(!checks.includes('continue-on-error'), 'checks.yml lets no step fail quietly');

	const scanJob = checks.split('  agentshield:\n')[1]?.split('\n  validate:')[0] ?? '';
	must(/node-version: '24\.19\.0'[\s\S]*run: npm ci --ignore-scripts[\s\S]*run: npm run scan:agents/.test(scanJob), 'the agentshield job installs the pinned scanner on Node 24.19.0 before running npm run scan:agents');
	must(!scanJob.includes('uses: affaan-m/agentshield'), 'the agentshield job runs the reviewed repository gate, not the published action');
}

function checkOtherWorkflows() {
	const eslint = workflowText('eslint.yml');
	must(eslint.includes("node-version: '24.19.0'"), 'eslint.yml uses Node 24.19.0');
	must(eslint.includes('--prefix "$RUNNER_TEMP/moderaty-eslint" --ignore-scripts'), 'eslint.yml installs ESLint apart from the app, without lifecycle scripts');
	must(!eslint.includes('--config .eslintrc.js'), 'eslint.yml does not point at the old .eslintrc.js');
	must(!eslint.includes('continue-on-error: true'), 'eslint.yml lets no step fail quietly');
	must(!existsSync(url('.github/workflows/codeql.yml')), 'no advanced CodeQL workflow beside the default setup');

	const ratchets = workflowText('ratchets.yml');
	for (const part of ['ref: ${{ github.event.pull_request.base.sha }}', '--baseline "$policy/.github/ratchets/baselines.json"', 'node "$policy/scripts/ratchets/run.mjs"', '--root "$GITHUB_WORKSPACE/candidate"']) {
		must(ratchets.includes(part), `ratchets.yml judges a candidate with the base revision: ${part}`);
	}
	must(ratchets.includes('::warning::Bootstrap'), 'ratchets.yml warns when it falls back to bootstrap');
	must(!ratchets.includes('continue-on-error'), 'ratchets.yml lets no step fail quietly');

	for (const name of ['ratchets.yml', 'adversarial-review.yml', 'claude-code-review.yml']) {
		const uses = [...workflowText(name).matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
		must(uses.length > 0 && uses.every((ref) => /@[0-9a-f]{40}$/.test(ref)), `${name} pins every action to a full commit SHA`);
	}

	const review = workflowText('claude-code-review.yml');
	const adversarial = workflowText('adversarial-review.yml');
	must(review.includes('--model haiku'), 'claude-code-review.yml reviews with Haiku');
	must(adversarial.includes('adversarial-review --provider claude --model claude-haiku-5-5'), 'adversarial-review.yml reviews with Haiku');
	must(adversarial.includes('CLAUDE_CODE_EFFORT_LEVEL: medium'), 'adversarial-review.yml uses medium effort');
	for (const [name, workflow] of [['claude-code-review.yml', review], ['adversarial-review.yml', adversarial]]) {
		must(workflow.includes('CLAUDE_CODE_SUBAGENT_MODEL: haiku'), `${name} sets delegated agents to Haiku`);
		must(workflow.includes("CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1'"), `${name} forces the delegated agent model`);
		must(!/--model (?:sonnet|opus|claude-sonnet|claude-opus)/u.test(workflow), `${name} names no Sonnet or Opus model`);
	}
	for (const part of ["classify_inline_comments: 'false'", '"CLAUDE_CODE_SUBAGENT_MODEL": "haiku"', '"CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1"']) {
		must(review.includes(part), `claude-code-review.yml has ${part}`);
	}

	const sentinel = workflowText('test-quality-sentinel.md');
	must(!/  pull_request:\n/.test(sentinel), 'test-quality-sentinel.md has no pull_request trigger');
	for (const part of ['if: github.event.pull_request.head.repo.id == github.event.repository.id', 'id: codex', 'bash: false', 'strict: true', 'edit: false', 'contents: read\n  pull-requests: read']) {
		must(sentinel.includes(part), `test-quality-sentinel.md restricts repository access: ${JSON.stringify(part)}`);
	}
	for (const part of ['copilot-requests: write', 'secrets.COPILOT_GITHUB_TOKEN']) must(!sentinel.includes(part), `test-quality-sentinel.md has no ${part}`);
	must(!existsSync(url('.github/workflows/test-quality-sentinel.lock.yml')), 'Sentinel stays source-only: no compiled workflow');
}

function checkDockerfile() {
	const dockerfile = read('Dockerfile');
	const instructions = dockerfile.split('\n').filter((line) => !line.startsWith('#')).join('\n');
	must(
		/COPY scripts\/install-dependencies\.mjs scripts\/install-dependencies\.mjs[\s\S]*?RUN --mount=type=cache,target=\/root\/\.npm,sharing=locked node scripts\/install-dependencies\.mjs\nCOPY \. \./.test(instructions),
		'Dockerfile installs with scripts/install-dependencies.mjs before copying the application (S6505)'
	);
	must(!/^(ARG|ENV) TURSO_/m.test(dockerfile), 'Dockerfile declares no TURSO_* ARG or ENV (S6472)');
	for (const name of ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN']) {
		must(dockerfile.includes(`--mount=type=secret,id=${name},env=${name}`), `Dockerfile passes ${name} as a BuildKit secret mount`);
	}
	must(/--mount=type=secret,id=TURSO_AUTH_TOKEN,env=TURSO_AUTH_TOKEN[\s\S]*?node scripts\/netlify-migrate\.mjs/.test(dockerfile), 'Dockerfile mounts the secrets on the migrate-gate RUN');
	must(/^# syntax=docker\/dockerfile:1$/m.test(dockerfile), 'Dockerfile keeps the BuildKit syntax directive');
	must(/--mount=type=secret,id=SOURCE_COMMIT,env=SOURCE_COMMIT[\s\S]*?node scripts\/write-commit-marker\.mjs/.test(dockerfile), 'Dockerfile mounts SOURCE_COMMIT on the commit marker RUN');
	must(/^ARG SOURCE_COMMIT$/m.test(dockerfile), 'Dockerfile keeps the ARG SOURCE_COMMIT build argument');
	must(!dockerfile.includes('SOURCE_COMMIT_SHA'), 'Dockerfile does not use SOURCE_COMMIT_SHA, which Coolify never defined');

	const runbook = read('docs/COOLIFY.md');
	must(/TURSO_AUTH_TOKEN[\s\S]*?Use Docker Build Secrets/.test(runbook), 'docs/COOLIFY.md marks the TURSO_* build variables as secret mounts');
	must(/Use Docker Build Secrets[\s\S]*?Environment Variables/.test(runbook), 'docs/COOLIFY.md says where "Use Docker Build Secrets" is');
	must(/Build Variable ON for `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`/.test(runbook), 'docs/COOLIFY.md requires Build Variable ON for the TURSO_* variables');
}

function checkLockedVersions() {
	const manifest = JSON.parse(read('package.json'));
	const { packages } = JSON.parse(read('package-lock.json'));
	must(manifest.scripts['scan:agents'] === 'node scripts/agentshield-scan.mjs', 'scan:agents runs the reviewed repository gate');
	must(manifest.devDependencies['ecc-agentshield'] === '1.6.0' && packages['node_modules/ecc-agentshield']?.version === '1.6.0', 'ecc-agentshield stays at the approved 1.6.0');
	// brace-expansion 5.0.12 holds a security fix; nested copies count too.
	const copies = Object.entries(packages).filter(([path]) => path === 'node_modules/brace-expansion' || path.endsWith('/node_modules/brace-expansion'));
	must(copies.length > 0, 'package-lock.json lists brace-expansion');
	for (const [path, { version }] of copies) must(atLeast(version, '5.0.12'), `${path} is ${version}, below the 5.0.12 security fix`);
}

function checkSchedule() {
	must(/^\*(\/\d+)? \* \* \* \*$/.test(netlifyCron.schedule), 'the Netlify schedule asks for a run every minute, or at a fixed step of minutes');
}

function checkFeedbackCorpus() {
	must(new Set(FEEDBACK_CORPUS.map((entry) => entry.text)).size === FEEDBACK_CORPUS.length, 'the labelled comments differ from each other');
	const languages = new Set(FEEDBACK_CORPUS.map((entry) => entry.lang));
	must(languages.size > 0, 'the corpus holds labelled comments');
	const holds = (lang, category, hasAbuse) => FEEDBACK_CORPUS.some((entry) => entry.lang === lang && entry.expected.category === category && entry.expected.hasAbuse === hasAbuse);
	for (const lang of languages) {
		for (const category of FEEDBACK_CATEGORIES) must(holds(lang, category, false), `the corpus has a ${lang} comment of kind ${category}`);
		must(holds(lang, 'none', true), `the corpus has a ${lang} comment that is abuse without feedback`);
	}
	for (const { text, expected } of FEEDBACK_CORPUS) {
		must(redactAbuse(concealEvidence(text, expected).text).redacted === 0, `no insult shows once concealed: ${JSON.stringify(text)}`);
	}
}

checkChecksWorkflow(workflowText('checks.yml'));
checkOtherWorkflows();
checkDockerfile();
checkLockedVersions();
checkSchedule();
checkFeedbackCorpus();

if (problems.length > 0) {
	console.error(`Configuration rules that do not hold:\n${problems.map((rule) => `- ${rule}`).join('\n')}`);
	process.exit(1);
}
console.log('Configuration rules hold.');
