// The mail server's side of the real Proton transport: tests replace only nodemailer.
import type { ProtonMailMessage } from './protonMail';

/** The account the transport signs in with. */
export const SMTP_ENV = { PROTON_SMTP_USERNAME: 'mail@moderaty.test', PROTON_SMTP_TOKEN: 'smtp-token' };

type Submitted = Omit<ProtonMailMessage, 'toEmail' | 'textPart' | 'htmlPart'> & { from: unknown; to: string; text: string; html: string };

/** The `nodemailer` module: `send` is the server, and `connect` runs as each connection is set up. */
export function mailServer(send: (message: ProtonMailMessage, timeout: number) => unknown, connect?: () => void) {
	return {
		default: {
			createTransport: ({ connectionTimeout }: { connectionTimeout: number }) => {
				connect?.();
				return {
					close: () => {},
					sendMail: async ({ from: _from, to, text, html, ...rest }: Submitted) => {
						const answer = (await send({ ...rest, toEmail: to, textPart: text, htmlPart: html }, connectionTimeout)) as { messageId?: string } | undefined;
						return { accepted: [to], rejected: [], response: '250 OK', messageId: answer?.messageId ?? '<test@moderaty.test>' };
					}
				};
			}
		}
	};
}

const EXCHANGES = {
	'retryable/throttled': { responseCode: 421 },
	'retryable/recipient_rejected': { code: 'EENVELOPE', responseCode: 450, command: 'RCPT TO' },
	'retryable/smtp': { command: 'EHLO' },
	'retryable/authentication': { code: 'EAUTH' },
	'retryable/tls': { code: 'ETLS' },
	'retryable/dns': { code: 'EDNS' },
	'retryable/sender_rejected': { code: 'EENVELOPE', command: 'MAIL FROM' },
	'permanent/rejected': { responseCode: 554 },
	'permanent/recipient_rejected': { code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO' },
	'unknown/timeout': { code: 'ETIMEDOUT' },
	'unknown/smtp': {}
};

export type Exchange = keyof typeof EXCHANGES;

/** A failed SMTP exchange that the transport reads as this outcome and category. */
export function smtpError(exchange: Exchange, reply: string): Error {
	return Object.assign(new Error(reply), EXCHANGES[exchange], { response: reply });
}

/** The outcome and category a failed exchange is read as. */
export const readAsExchange = (exchange: Exchange) => exchange.split('/') as ['retryable' | 'permanent' | 'unknown', string];
