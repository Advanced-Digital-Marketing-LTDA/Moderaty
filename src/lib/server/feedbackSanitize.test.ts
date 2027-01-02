import fc from 'fast-check';
import { expect, test } from 'vitest';
import { ABUSE_TERMS } from './feedbackLexicon';
import { CONCEALED_MESSAGE, REDACTION, concealEvidence, redactAbuse, sanitizeClaim } from './feedbackSanitize';
import './testarbitraries';

const LOOKALIKES: Record<string, string> = { o: '0', i: '1', e: '3€', a: '4@', s: '5$', t: '7+', b: '8', l: '£' };
const ACCENTS: Record<string, string> = { a: 'áã', e: 'éê', i: 'í', o: 'óõ', u: 'ú', c: 'ç' };

/** With this letter masked, one word of a phrase reads as an insult of its own ("sh*t up"). */
const readsAlone = (term: string, index: number) => {
	const start = term.lastIndexOf(' ', index) + 1;
	const word = term.slice(start).split(' ')[0];
	return term.includes(' ') && ABUSE_TERMS.some((other) => other.length === word.length && [...other].every((letter, at) => at === index - start || letter === word[at]));
};
/** A lexicon term written the way commenters dodge filters: casing, lookalikes, accents, one masked vowel, odd spacing. */
const abuseArb = fc
	.tuple(fc.constantFrom(...ABUSE_TERMS), fc.array(fc.nat({ max: 9 }), { minLength: 40, maxLength: 40 }), fc.constantFrom(' ', '   ', '-', '. ', '\n'))
	.map(([term, rolls, gap]) => {
		const vowels = [...term.matchAll(/[aeiou]/g)].map((match) => match.index).filter((index) => !readsAlone(term, index));
		const masked = !term.includes('*') && vowels.length && rolls[38] === 0 ? vowels[rolls[39] % vowels.length] : -1;
		const disguise = (letter: string, index: number) => {
			const [roll, pick] = rolls.slice(index % 38);
			if (letter === ' ') return gap;
			if (index === masked) return '*';
			if (roll === 0 && LOOKALIKES[letter]) return LOOKALIKES[letter][pick % LOOKALIKES[letter].length];
			if (roll === 1 && ACCENTS[letter]) return ACCENTS[letter][pick % ACCENTS[letter].length];
			return roll < 5 ? letter.toUpperCase() : letter;
		};
		return { abuse: true, text: [...term].map(disguise).join('') };
	});
// Innocent words, several of which contain a term or fold onto one without its accents.
const cleanArb = fc.constantFrom('audio', 'Class', 'computar', 'Scunthorpe', 'pós-graduação', 'pôs', 'therapist', 'analyzing', 'a', '7').map((text) => ({ abuse: false, text }));
const separatorArb = fc.constantFrom(' ', ' ', ' ', '  ', ', ', '. ', ' — ', '! ', '?! ', '\n');
const commentArb = fc.array(fc.record({ token: fc.oneof(cleanArb, cleanArb, abuseArb), separator: separatorArb }), { maxLength: 9 }).map((parts) => {
	const text = (render: (token: { abuse: boolean; text: string }) => string) => parts.map(({ token, separator }) => render(token) + separator).join('');
	return {
		original: text((token) => token.text),
		// Neighbouring masks read as one.
		masked: text((token) => (token.abuse ? REDACTION : token.text)).replace(new RegExp(`${REDACTION}(\\s+${REDACTION})+`, 'g'), REDACTION),
		abuse: parts.filter(({ token }) => token.abuse).length,
		readable: parts.filter(({ token }) => !token.abuse && token.text.length > 1).length
	};
});

test('every listed insult is masked however it is disguised, and every other character is left alone', () => {
	fc.assert(
		fc.property(commentArb, ({ original, masked, abuse }) => {
			expect(redactAbuse(original)).toEqual({ text: masked, redacted: abuse });
		}),
		{ numRuns: 500 }
	);
});

test('a mask never bridges the halves of a phrase back into view', () => {
	const words = (term: string) => term.split(' ');
	const phrases = ABUSE_TERMS.filter((term) => term.includes(' ') && !words(term).some((word) => ABUSE_TERMS.includes(word)));
	fc.assert(
		fc.property(fc.constantFrom(...phrases), fc.nat(), fc.constantFrom(...ABUSE_TERMS.filter((term) => !term.includes(' '))), (phrase, at, inserted) => {
			const split = 1 + (at % (words(phrase).length - 1));
			expect(redactAbuse(words(phrase).toSpliced(split, 0, inserted).join(' ')).text).toBe(REDACTION);
		})
	);
});

test('a term inside a longer word is not an insult', () => {
	fc.assert(
		fc.property(fc.constantFrom(...ABUSE_TERMS), fc.constantFrom(['zq', ''], ['', 'zq'], ['zq', 'zq'], ['*', ''], ['', '9']), (term, [before, after]) => {
			const word = before + term.replaceAll(' ', '') + after;
			expect(redactAbuse(word)).toEqual({ text: word, redacted: 0 });
		})
	);
});

test('evidence is concealed whole when the classifier saw abuse or masking leaves too little to read', () => {
	fc.assert(
		fc.property(commentArb, fc.constantFrom(true, false, undefined), ({ original, masked, abuse, readable }, hasAbuse) => {
			const concealed = hasAbuse === true || (abuse > 0 && readable < 2);
			expect(concealEvidence(original, { hasAbuse })).toEqual({ text: concealed ? CONCEALED_MESSAGE : masked, concealed, redacted: abuse });
			if (hasAbuse === undefined) expect(concealEvidence(original)).toEqual(concealEvidence(original, {}));
		})
	);
});

test('a claim is kept as written, masked, or dropped when nothing readable survives', () => {
	fc.assert(
		fc.property(commentArb, ({ original, masked, abuse, readable }) => {
			expect(sanitizeClaim(original)).toBe(abuse === 0 ? original : readable < 2 ? '' : masked);
		})
	);
});

test('an exclamation mark after an insult never hides it, and one standing in for an i still masks', () => {
	fc.assert(
		fc.property(fc.constantFrom(...ABUSE_TERMS), fc.constantFrom('!', '!!!', '?!', '! ', '!*', '！'), fc.nat(), (term, ending, pick) => {
			expect(redactAbuse(term + ending)).toEqual({ text: REDACTION + ending, redacted: 1 });
			const inside = [...term.slice(0, -1).matchAll(/i(?! )/g)].map((match) => match.index);
			if (inside.length !== 0) {
				const at = inside[pick % inside.length];
				expect(redactAbuse(`${term.slice(0, at)}!${term.slice(at + 1)}`)).toEqual({ text: REDACTION, redacted: 1 });
			}
		}),
		{ numRuns: 500 }
	);
});
