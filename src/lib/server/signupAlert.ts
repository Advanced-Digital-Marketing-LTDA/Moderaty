// Operator alert for each new hosted sign-up. The intent row commits inside the
// consent transaction that creates the account, so sign-up never waits on SMTP
// and an SMTP failure can never roll a sign-up back. Cron sends at most one due
// alert per tick to the fixed contact inbox and retries failures. A stable
// Message-ID makes the narrow at-least-once retry after a crash identifiable.
import { createHash, randomBytes } from 'node:crypto';
import { and, asc, eq, isNull, lte } from 'drizzle-orm';
import { env } from '$env/dynamic/private';
import { db } from './db';
import { signupAlerts, users } from './db/schema';
import { escapeHtml } from './emailText';
import { DeadlineExceededError } from './http';
import { isOfficialHosted } from './welcomeEnrollment';
import { sendProtonMailEmail, ProtonMailConfigurationError, ProtonMailSubmissionError, type ProtonMailMessage } from './protonMail';

// Longer than the SMTP client's hard 10-second deadline: the crash lease, and the first retry delay.
const LEASE_MS = 60_000;
// Failed sends back off exponentially from LEASE_MS up to this cap; a permanent provider rejection waits the cap.
export const MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;

/** Delay before the next attempt after `failures` failed sends (1 = first failure). */
export function retryDelayMs(failures: number, permanent: boolean): number {
	if (permanent) return MAX_RETRY_DELAY_MS;
	return Math.min(LEASE_MS * 2 ** (failures - 1), MAX_RETRY_DELAY_MS);
}

type Handle = Pick<typeof db, 'insert'>;

/** Records the alert intent in the caller's sign-up transaction. Self-hosted deployments record nothing. */
export async function enqueueSignupAlert(tx: Handle, userId: string): Promise<void> {
	if (!isOfficialHosted()) return;
	await tx.insert(signupAlerts).values({ userId, dueAt: new Date().toISOString() }).onConflictDoNothing();
}

/** The deployment's host, so alerts from different deployments are told apart. Missing or invalid APP_URL throws. */
function deploymentHost(): string {
	const appUrl = env.APP_URL;
	if (!appUrl) throw new ProtonMailConfigurationError('APP_URL is not configured');
	return new URL(appUrl).host;
}

/** Plaintext and escaped HTML with only the account id, sign-up time, sign-in method and deployment host. */
export function buildSignupAlert(input: { userId: string; signedUpAt: string; host: string }): ProtonMailMessage {
	const textPart = [
		'A new account signed up for Moderaty.',
		'',
		`Account id: ${input.userId}`,
		`Signed up: ${input.signedUpAt} (UTC)`,
		'Sign-in method: Google',
		`Deployment: ${input.host}`
	].join('\n');
	const htmlPart = ['<p>', escapeHtml(textPart).replaceAll('\n', '<br>'), '</p>'].join('');
	// Hash the id with the host: the same id in two databases must not share a Message-ID.
	const identity = createHash('sha256').update(`${input.host}:${input.userId}`).digest('hex');
	return {
		toEmail: 'contact@moderaty.com',
		messageId: ['<moderaty-signup-', identity, '@moderaty.com>'].join(''),
		subject: 'New sign-up — Moderaty',
		textPart,
		htmlPart
	};
}

/** Claims one due alert and acknowledges only the same claim. A failure re-queues it with backoff and throws. */
async function deliverSignupAlert(userId: string, deadline: number): Promise<'sent' | 'deferred'> {
	const claim = randomBytes(16).toString('hex');
	const [alert] = await db.update(signupAlerts)
		.set({ claim, dueAt: new Date(Date.now() + LEASE_MS).toISOString() })
		.where(and(eq(signupAlerts.userId, userId), isNull(signupAlerts.sentAt), lte(signupAlerts.dueAt, new Date().toISOString())))
		.returning();
	if (!alert) return 'deferred';
	const ownedClaim = and(eq(signupAlerts.userId, userId), eq(signupAlerts.claim, claim));
	try {
		const account = await db.select({ createdAt: users.createdAt }).from(users).where(eq(users.id, userId)).get();
		if (!account) throw new Error('signup alert account row is missing');
		await sendProtonMailEmail(buildSignupAlert({ userId, signedUpAt: account.createdAt, host: deploymentHost() }), deadline);
		const acknowledged = await db.update(signupAlerts)
			.set({ sentAt: new Date().toISOString(), dueAt: null, claim: null })
			.where(ownedClaim).returning({ userId: signupAlerts.userId });
		if (acknowledged.length !== 1) throw new Error('signup alert delivery claim was lost');
		return 'sent';
	} catch (cause) {
		if (cause instanceof DeadlineExceededError) {
			await db.update(signupAlerts).set({ claim: null, dueAt: new Date(Date.now() + LEASE_MS).toISOString() }).where(ownedClaim);
			console.info('[signup-alert] deferred after shared deadline', { userId });
			return 'deferred';
		}
		const failures = alert.attempts + 1;
		const permanent = cause instanceof ProtonMailSubmissionError && cause.outcome === 'permanent';
		await db.update(signupAlerts)
			.set({ claim: null, attempts: failures, dueAt: new Date(Date.now() + retryDelayMs(failures, permanent)).toISOString() })
			.where(ownedClaim);
		// Provider replies can echo addresses; only fixed configuration diagnostics are logged verbatim.
		const diagnostic = cause instanceof ProtonMailConfigurationError || (cause instanceof Error && cause.message.startsWith('signup alert'))
			? cause.message : 'delivery failed';
		console.error('[signup-alert] retry remains queued:', diagnostic, { userId, failures, permanent });
		throw new Error('Signup alert delivery failed; retry queued.');
	}
}

/** Cron entry point: at most one due alert per invocation, and nothing on self-hosted deployments. */
export async function sendDueSignupAlert(deadline: number): Promise<{ sent: number; errors: number }> {
	if (!isOfficialHosted() || Date.now() >= deadline) return { sent: 0, errors: 0 };
	const due = await db.select({ userId: signupAlerts.userId }).from(signupAlerts)
		.where(and(isNull(signupAlerts.sentAt), lte(signupAlerts.dueAt, new Date().toISOString())))
		.orderBy(asc(signupAlerts.dueAt), asc(signupAlerts.userId)).limit(1).get();
	if (!due) return { sent: 0, errors: 0 };
	try {
		return { sent: await deliverSignupAlert(due.userId, deadline) === 'sent' ? 1 : 0, errors: 0 };
	} catch {
		return { sent: 0, errors: 1 };
	}
}
