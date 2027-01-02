import { mount, flushSync } from 'svelte';
import Wrapper from './Wrapper.svelte';

const component = mount(Wrapper, { target: document.getElementById('app') });
// The browser test drives the refreshes.
window.updateRecovery = (rows) => {
	component.updateRecovery(rows);
	flushSync();
};
