import type { Ctx } from '../env';
import type { ModelConfig } from '../db';
import { openSecret } from '../crypto';
import type { ProviderDeps } from './chat';

/** Provider dependencies bound to a request context: global fetch, secret resolution, subrequest budget. */
export function providerDeps(c: Ctx): ProviderDeps {
	return {
		fetch: (input, init) => fetch(input, init),
		resolveKey: (m: ModelConfig) => openSecret(c.env, m.api_key),
		onRequest: () => c.budget.take(),
	};
}
