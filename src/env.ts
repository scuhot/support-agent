// Bindings, vars and secrets. Everything optional is feature-detected at runtime.
export interface Env {
	DB: D1Database;
	DOCS: R2Bucket;
	ASSETS?: Fetcher;
	/** Cloudflare Vectorize index. Absent locally (wrangler dev): the in-D1 brute-force store is used instead. */
	VECTORIZE?: VectorizeIndex;

	// vars
	APP_NAME?: string;
	/** Tenant used by the email handler when the recipient address is not mapped to a tenant. */
	DEFAULT_TENANT?: string;
	/** Cloudflare Access: team domain (e.g. "acme.cloudflareaccess.com") and application AUD tag. */
	ACCESS_TEAM_DOMAIN?: string;
	ACCESS_AUD?: string;
	/** Override for tests/mocks; defaults to https://slack.com/api */
	SLACK_API_BASE?: string;
	/** Max outbound subrequests per invocation (free plan hard limit is 50). */
	SUBREQUEST_BUDGET?: string;
	ENABLE_TEST_ROUTES?: string;

	// secrets
	/** Master key for AES-GCM encryption of secrets stored in D1. Required. */
	ENCRYPTION_KEY?: string;
	/** Bearer token for the admin panel / admin API (alternative or addition to Cloudflare Access). */
	ADMIN_TOKEN?: string;
	/** Optional Sentry DSN for error reporting. */
	SENTRY_DSN?: string;

	// provider keys referenced as "${NAME}" from model configs are read from here too
	[key: string]: unknown;
}

export interface Ctx {
	env: Env;
	ec: ExecutionContext;
	db: D1Database;
	budget: Budget;
	origin: string;
}

/** Counts outbound subrequests so one invocation never exceeds the Workers free-plan limit (50). */
export class Budget {
	used = 0;
	constructor(public max = 45) {}
	take(n = 1): void {
		if (this.used + n > this.max) throw new BudgetError(`subrequest budget exhausted (${this.used}/${this.max})`);
		this.used += n;
	}
	left(): number {
		return this.max - this.used;
	}
}
export class BudgetError extends Error {}

export function mkCtx(env: Env, ec: ExecutionContext, origin = ''): Ctx {
	const max = Number(env.SUBREQUEST_BUDGET || 45);
	return { env, ec, db: env.DB, budget: new Budget(Number.isFinite(max) && max > 0 ? max : 45), origin };
}
