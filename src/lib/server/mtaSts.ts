/**
 * MTA-STS policy (RFC 8461) for mail to the moderaty.com domain, which Proton
 * Mail receives. Served at https://mta-sts.moderaty.com/.well-known/mta-sts.txt
 * once that host points at the app and `_mta-sts` TXT announces the policy id.
 *
 * `testing` mode only asks senders to report TLS failures (to the `_smtp._tls`
 * TLS-RPT address); it never blocks delivery. Moving to `enforce` is a
 * deliberate later change, together with a new `_mta-sts` id.
 */
export const MTA_STS_MX_HOSTS: readonly string[] = Object.freeze(['mail.protonmail.ch', 'mailsec.protonmail.ch']);

export const MTA_STS_MODE = 'testing';

/** One day: short while in testing mode, so a policy change propagates quickly. */
export const MTA_STS_MAX_AGE_SECONDS = 86_400;

export const MTA_STS_POLICY = [
	'version: STSv1',
	`mode: ${MTA_STS_MODE}`,
	...MTA_STS_MX_HOSTS.map((host) => `mx: ${host}`),
	`max_age: ${MTA_STS_MAX_AGE_SECONDS}`,
	''
].join('\r\n');
