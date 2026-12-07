import { retiredSlugRedirectTests } from '$lib/server/testRetiredSlug';
import * as route from './+server';

retiredSlugRedirectTests(route, '/tools/youtube-money-calculator/', '/tools/youtube-income-estimator/', '?utm_source=newsletter');
