import { testRules } from './ruleTester';
import type { RuleTestInput } from './ruleTesterContract';

// The regex safety check can keep a thread busy for seconds, so it runs off the page's own thread.
self.onmessage = (event: MessageEvent<RuleTestInput>) => {
	self.postMessage(testRules(event.data.rules, event.data.comments));
};
