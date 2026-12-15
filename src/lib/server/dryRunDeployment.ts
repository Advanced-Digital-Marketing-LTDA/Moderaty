import { env } from '$env/dynamic/private';

/**
 * Whether this server runs with DRY_RUN=true (MD-110). The dashboard and every
 * channel tab use it to show the dry-run deployment banner.
 */
export function isDryRunDeployment(): boolean {
	return env.DRY_RUN === 'true';
}
