// JSON API for the PWA. Every /api/* route requires "Authorization: Bearer <API_TOKEN>".
import { getProperties, sendProperties, TuyaError, type Property } from './tuya';

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const enc = new TextEncoder();

/** Constant-time token check. Both sides are hashed first so lengths always match. */
export async function isAuthorized(request: Request, apiToken: string | undefined): Promise<boolean> {
	if (!apiToken) return false; // fail closed if the secret is not configured
	const header = request.headers.get('Authorization') ?? '';
	const given = header.startsWith('Bearer ') ? header.slice(7) : '';
	const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(given)), crypto.subtle.digest('SHA-256', enc.encode(apiToken))]);
	return crypto.subtle.timingSafeEqual(a, b);
}

export interface VisitsQuery {
	limit: number;
	before?: number;
	from?: number;
	to?: number;
	includeFlagged: boolean;
}

const MAX_LIMIT = 200;

function intParam(params: URLSearchParams, name: string): number | undefined {
	const raw = params.get(name);
	if (raw === null || raw === '') return undefined;
	const n = Number(raw);
	if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, `${name} must be a non-negative integer (ms since epoch for times)`);
	return n;
}

export function parseVisitsQuery(params: URLSearchParams): VisitsQuery {
	const limit = intParam(params, 'limit') ?? 50;
	if (limit < 1 || limit > MAX_LIMIT) throw new HttpError(400, `limit must be between 1 and ${MAX_LIMIT}`);
	const flagged = params.get('include_flagged');
	return {
		limit,
		before: intParam(params, 'before'),
		from: intParam(params, 'from'),
		to: intParam(params, 'to'),
		includeFlagged: flagged === '1' || flagged === 'true',
	};
}

interface VisitRow {
	started_at: number;
	ended_at: number;
	weight_g: number;
	duration_s: number;
	parts: number;
	flag: string | null;
}

const toVisit = (r: VisitRow) => ({
	startedAt: r.started_at,
	endedAt: r.ended_at,
	weightG: r.weight_g,
	durationS: r.duration_s,
	parts: r.parts,
	flags: r.flag ? r.flag.split(',') : [],
});

async function listVisits(env: Env, q: VisitsQuery) {
	const where: string[] = [];
	const binds: number[] = [];
	if (!q.includeFlagged) where.push('flag IS NULL');
	if (q.before !== undefined) where.push(`started_at < ?${binds.push(q.before)}`);
	if (q.from !== undefined) where.push(`started_at >= ?${binds.push(q.from)}`);
	if (q.to !== undefined) where.push(`started_at < ?${binds.push(q.to)}`);
	const sql = `SELECT * FROM visits ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY started_at DESC LIMIT ?${binds.push(q.limit + 1)}`;
	const { results } = await env.DB.prepare(sql)
		.bind(...binds)
		.all<VisitRow>();
	const page = results.slice(0, q.limit);
	return {
		visits: page.map(toVisit),
		// Pass as ?before= to get the next (older) page; null when there is none.
		nextBefore: results.length > q.limit ? page[page.length - 1].started_at : null,
	};
}

const FAULT_LABELS = ['motor_fault', 'program_fault', 'g_sensor_fault'];
const prop = (props: Property[], code: string) => props.find((p) => p.code === code)?.value;

async function status(env: Env) {
	const [props, lastVisit, lastCleaning, cursor] = await Promise.all([
		getProperties(env),
		env.DB.prepare(`SELECT * FROM visits WHERE flag IS NULL ORDER BY started_at DESC LIMIT 1`).first<VisitRow>(),
		env.DB.prepare(`SELECT started_at, ended_at FROM cleanings ORDER BY started_at DESC LIMIT 1`).first<{ started_at: number; ended_at: number | null }>(),
		env.DB.prepare(`SELECT value FROM meta WHERE key = 'cursor'`).first<{ value: string }>(),
	]);
	const faultBits = Number(prop(props, 'fault') ?? 0);
	return {
		catPresent: prop(props, 'monitoring') === true,
		cleaning: prop(props, 'Clean') === true,
		faults: FAULT_LABELS.filter((_, i) => faultBits & (1 << i)),
		lastVisit: lastVisit ? toVisit(lastVisit) : null,
		lastCleaning: lastCleaning ? { startedAt: lastCleaning.started_at, endedAt: lastCleaning.ended_at } : null,
		syncedUntil: cursor ? Number(cursor.value) : null, // visits are ingested up to this time (ms)
		raw: Object.fromEntries(props.map((p) => [p.code, p.value])),
	};
}

async function triggerClean(env: Env) {
	const props = await getProperties(env);
	if (prop(props, 'monitoring') === true) throw new HttpError(409, 'Cat is in the litter box; not starting a clean');
	if (prop(props, 'Clean') === true) throw new HttpError(409, 'A cleaning cycle is already running');
	await sendProperties(env, { Clean: true });
	return { started: true };
}

const json = (body: unknown, status = 200, headers: HeadersInit = {}) => Response.json(body, { status, headers });

export async function handleApi(request: Request, env: Env): Promise<Response> {
	try {
		if (!(await isAuthorized(request, env.API_TOKEN))) {
			return json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
		}
		const { pathname, searchParams } = new URL(request.url);
		const route = `${request.method} ${pathname}`;
		switch (route) {
			case 'GET /api/status':
				return json(await status(env));
			case 'GET /api/visits':
				return json(await listVisits(env, parseVisitsQuery(searchParams)));
			case 'POST /api/clean':
				return json(await triggerClean(env), 202);
		}
		if (['/api/status', '/api/visits', '/api/clean'].includes(pathname)) throw new HttpError(405, `Method ${request.method} not allowed`);
		throw new HttpError(404, 'Not found');
	} catch (e) {
		if (e instanceof HttpError) return json({ error: e.message }, e.status);
		if (e instanceof TuyaError) {
			console.error('Tuya error', e);
			return json({ error: 'Litter box cloud (Tuya) request failed', detail: e.message, tuyaCode: e.code ?? null }, 502);
		}
		console.error('Unhandled API error', e);
		return json({ error: 'Internal error' }, 500);
	}
}
