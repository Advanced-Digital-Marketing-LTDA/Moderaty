// Test helper: a stand-in for the OpenAI chat-completions endpoint. Tests only — never imported by app code.
import { expect, vi } from 'vitest';
import { samplingParams } from './openaiChat';

/** A provider response whose first message carries `content`. */
export const chatReply = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content } }] }));

/** Replaces fetch with a provider that answers every request from `answer`. */
export function stubChat(answer: (init: RequestInit) => Response | Promise<Response>) {
	const fetch = vi.fn(async (_url: string, init: RequestInit) => answer(init));
	vi.stubGlobal('fetch', fetch);
	return fetch;
}

/** The one-time marker, instructions and untrusted payload of a request, once its fence is proven intact. */
export function readChat(init: RequestInit) {
	const { messages, ...body } = JSON.parse(init.body as string) as { messages: { role: string; content: string }[] } & Record<string, unknown>;
	expect(messages.map(({ role }) => role)).toEqual(['system', 'user']);
	const [system, user] = messages.map(({ content }) => content);
	const tag = /<(data-[0-9a-f]{16})>/.exec(system)![1];
	const [opening, closing] = [`<${tag}>\n`, `\n</${tag}>`];
	expect(system).toContain(closing.trim());
	expect(user.startsWith(opening) && user.endsWith(closing)).toBe(true);
	return { body, tag, system, payload: user.slice(opening.length, -closing.length) };
}

/** The request went to the chat endpoint as JSON, billed to `apiKey`, asking `model` for a JSON object. */
export function expectChatRequest([url, init]: [string, RequestInit], apiKey: string, model: string): void {
	expect(new URL(url).href).toBe('https://api.openai.com/v1/chat/completions');
	expect(init.method).toBe('POST');
	expect(init.headers).toEqual({ Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' });
	expect(readChat(init).body).toEqual({ model, response_format: { type: 'json_object' }, ...samplingParams(model) });
}
