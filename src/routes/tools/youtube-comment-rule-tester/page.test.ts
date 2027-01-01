import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import type { RuleDraft, SampleComment } from '$lib/tools/ruleTesterContract';
import { visibleText, withoutHtmlComments } from '../../blogs/article-text';
import RuleTester from './+page.svelte';

const form = vi.hoisted(() => ({ rules: [] as unknown[], comments: [] as unknown[] }));
vi.mock('$lib/tools/ruleTester.worker?worker', () => ({ default: class {} }));
vi.mock('$lib/tools/rule-tester-content', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/tools/rule-tester-content')>()),
	get EXAMPLE_RULES() { return form.rules; },
	get EXAMPLE_COMMENTS() { return form.comments; }
}));

const rule = fc.record({
	type: fc.constantFrom('keyword', 'regex', 'user'),
	pattern: fc.stringMatching(/^[a-z]{0,6}$/),
	action: fc.constantFrom('hold', 'reject', 'delete', 'ban')
}) as fc.Arbitrary<RuleDraft>;
const comment = fc.record({ text: fc.stringMatching(/^[a-z ]{0,10}$/), authorChannelId: fc.constant('') }) as fc.Arbitrary<SampleComment>;
const text = (html: string) => visibleText(withoutHtmlComments(html)).replace(/\s+/g, ' ').trim();

test('however many rules and comments there are, every field and button has its own name', () => {
	fc.assert(
		fc.property(fc.array(rule, { minLength: 1, maxLength: 6 }), fc.array(comment, { minLength: 1, maxLength: 6 }), (rules, comments) => {
			form.rules = rules;
			form.comments = comments;
			const { body } = render(RuleTester, { props: { data: { locale: 'en' as const, canonical: null, siteOrigin: 'https://moderaty.example' } } });
			const panel = body.match(/<form\b[\s\S]*<\/form>/)![0];
			const labels = new Map([...panel.matchAll(/<label for="([^"]+)"[^>]*>([\s\S]*?)<\/label>/g)].map(([, id, name]) => [id, text(name)]));
			const fields = [...panel.matchAll(/<(?:input|select|textarea)\b[^>]*\bid="([^"]+)"/g)].map(([, id]) => id);
			// Type, action and pattern for each rule; each comment's text, and its author when a rule matches authors.
			const authored = rules.some((one) => one.type === 'user');
			expect(fields).toHaveLength(rules.length * 3 + comments.length * (authored ? 2 : 1));
			expect(new Set(fields).size).toBe(fields.length);
			const names = fields.map((id) => labels.get(id));
			for (const [, attributes, inner] of panel.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
				names.push(/aria-label="([^"]+)"/.exec(attributes)?.[1] ?? text(inner));
			}
			for (const name of names) expect(name).toBeTruthy();
			expect(new Set(names).size).toBe(names.length);
		}),
		{ numRuns: 100 }
	);
});
