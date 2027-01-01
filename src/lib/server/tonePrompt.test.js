import fc from 'fast-check';
import { expect, test } from 'vitest';

import {
	LGBTQIA_PROTECTION_SECTION,
	TONE_PROMPT,
	WOMEN_PROTECTION_SECTION,
	buildTonePrompt
} from './tonePrompt.js';

test('buildTonePrompt with no protections returns exactly TONE_PROMPT', () => {
	// Byte-identical: the live calibration of the base rubric must never drift
	// when protections are off.
	const off = fc.constantFrom(undefined, null, 0);
	const settings = fc.option(fc.record({ protectLgbtqia: off, protectWomen: off }, { requiredKeys: [] }), { nil: undefined });
	fc.assert(
		fc.property(settings, (protections) => {
			expect(buildTonePrompt(protections)).toBe(TONE_PROMPT);
		})
	);
});

test('buildTonePrompt appends only the enabled protection sections', () => {
	const flag = fc.constantFrom(undefined, null, 0, 1);
	fc.assert(
		fc.property(flag, flag, (protectLgbtqia, protectWomen) => {
			const prompt = buildTonePrompt({ protectLgbtqia, protectWomen });
			const sections = [...(protectLgbtqia ? [LGBTQIA_PROTECTION_SECTION] : []), ...(protectWomen ? [WOMEN_PROTECTION_SECTION] : [])];
			expect(prompt).toBe([TONE_PROMPT, ...sections].join('\n\n'));
			// A disabled section must never leak in through the other flag.
			if (!protectWomen) expect(prompt).not.toContain(WOMEN_PROTECTION_SECTION);
			if (!protectLgbtqia) expect(prompt).not.toContain(LGBTQIA_PROTECTION_SECTION);
		})
	);
});
