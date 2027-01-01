// Test helper: generated contact requests, and what a reader sees of an e-mail. Test-only.
import fc from 'fast-check';

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' };

/** What a reader of an HTML part sees: line breaks and paragraphs become lines, entities become characters. */
export const visibleText = (html: string): string =>
	html
		.split(/(<[^>]*>)/)
		// Every second part is a tag.
		.map((part, i) => (i % 2 ? (part === '<br>' ? '\n' : '') : part.replace(/&(lt|gt|quot|#39|amp);/g, (_, name: string) => ENTITIES[name])))
		.join('');

/** The part of an address before the @: every dot in it stands between two other characters. */
export const localArb = fc.stringMatching(/^[A-Za-z0-9'+_-]{1,4}(\.[A-Za-z0-9'+_-]{1,4}){0,2}$/);

/** Text that is markup in HTML as often as not. */
export const markupArb = fc.array(fc.constantFrom('a', 'B', '7', ' ', '\n', '&', '<', '>', '"', "'", '<script>', '&lt;', 'é', '💣'), { minLength: 1, maxLength: 12 }).map((parts) => parts.join(''));

/** What one visitor sends with the contact form, already parsed. */
export const contactInputArb = fc.record({
	name: markupArb.map((name) => `N${name}`),
	message: fc.option(
		markupArb.map((message) => `Message ${message}`),
		{ nil: null, freq: 3 }
	),
	consentText: fc.string({ minLength: 1 }),
	ip: fc.ipV4(),
	userAgent: fc.string({ minLength: 1 })
});
