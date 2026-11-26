// Signed Tuya Cloud OpenAPI client.
// Signing: https://developer.tuya.com/en/docs/iot/new-singnature

export class TuyaError extends Error {
	constructor(
		message: string,
		readonly code?: number,
		readonly httpStatus?: number,
	) {
		super(message);
		this.name = 'TuyaError';
	}
}

const enc = new TextEncoder();
const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256(text: string): Promise<string> {
	return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function hmacSha256(secret: string, message: string): Promise<string> {
	const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(message))).toUpperCase();
}

type Query = Record<string, string | number | undefined>;

/** Tuya signs the path with its query parameters sorted by key (empty ones dropped). */
function pathWithQuery(path: string, query: Query = {}): string {
	const qs = Object.keys(query)
		.sort()
		.filter((k) => query[k] !== undefined && query[k] !== '')
		.map((k) => `${k}=${query[k]}`)
		.join('&');
	return qs ? `${path}?${qs}` : path;
}

async function tuyaRequest<T>(env: Env, method: 'GET' | 'POST', path: string, opts: { query?: Query; body?: unknown; token?: string } = {}): Promise<T> {
	const url = pathWithQuery(path, opts.query);
	const label = `Tuya ${path.replace(env.TUYA_DEVICE_ID, '{device}')}`; // for error messages; keeps the device ID out of API responses
	const token = opts.token ?? '';
	const t = Date.now().toString();
	const bodyText = opts.body === undefined ? '' : JSON.stringify(opts.body);
	const stringToSign = [method, await sha256(bodyText), '', url].join('\n');
	const sign = await hmacSha256(env.TUYA_ACCESS_SECRET, env.TUYA_ACCESS_ID + token + t + stringToSign);

	let res: Response;
	let text: string;
	try {
		res = await fetch(env.TUYA_BASE_URL + url, {
			method,
			headers: {
				client_id: env.TUYA_ACCESS_ID,
				sign,
				t,
				sign_method: 'HMAC-SHA256',
				access_token: token,
				'Content-Type': 'application/json',
			},
			body: bodyText || undefined,
		});
		text = await res.text();
	} catch (e) {
		throw new TuyaError(`${label}: request failed: ${e instanceof Error ? e.message : String(e)}`);
	}
	let json: { success?: boolean; result?: T; msg?: string; code?: number };
	try {
		json = JSON.parse(text);
	} catch {
		throw new TuyaError(`${label}: HTTP ${res.status}, non-JSON response: ${text.slice(0, 200)}`, undefined, res.status);
	}
	if (!json.success) {
		throw new TuyaError(`${label}: error ${json.code}: ${json.msg}`, json.code, res.status);
	}
	return json.result as T;
}

// ---- Access token, cached in memory and in D1 so cron runs reuse it ----

const TOKEN_MARGIN_MS = 5 * 60_000; // refresh 5 min before expiry
// Tuya codes for an invalid/expired access token.
const TOKEN_ERROR_CODES = new Set([1010, 1011]);

let memToken: { token: string; exp: number } | undefined;

async function fetchNewToken(env: Env): Promise<string> {
	const r = await tuyaRequest<{ access_token: string; expire_time: number }>(env, 'GET', '/v1.0/token', { query: { grant_type: 1 } });
	memToken = { token: r.access_token, exp: Date.now() + r.expire_time * 1000 };
	await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('tuya_token', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
		.bind(JSON.stringify(memToken))
		.run();
	return memToken.token;
}

async function getToken(env: Env): Promise<string> {
	const fresh = (c?: { exp: number }) => c && c.exp - TOKEN_MARGIN_MS > Date.now();
	if (fresh(memToken)) return memToken!.token;
	const row = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'tuya_token'`).first<{ value: string }>();
	if (row) {
		const cached = JSON.parse(row.value) as { token: string; exp: number };
		if (fresh(cached)) {
			memToken = cached;
			return cached.token;
		}
	}
	return fetchNewToken(env);
}

/** Authenticated request; on an invalid-token error, fetches a new token and retries once. */
async function authed<T>(env: Env, method: 'GET' | 'POST', path: string, opts: { query?: Query; body?: unknown } = {}): Promise<T> {
	try {
		return await tuyaRequest<T>(env, method, path, { ...opts, token: await getToken(env) });
	} catch (e) {
		if (!(e instanceof TuyaError && e.code !== undefined && TOKEN_ERROR_CODES.has(e.code))) throw e;
		return tuyaRequest<T>(env, method, path, { ...opts, token: await fetchNewToken(env) });
	}
}

// ---- Device API ----

export interface Property {
	code: string;
	value: unknown;
	time: number;
}

export async function getProperties(env: Env): Promise<Property[]> {
	const r = await authed<{ properties: Property[] }>(env, 'GET', `/v2.0/cloud/thing/${env.TUYA_DEVICE_ID}/shadow/properties`);
	return r.properties;
}

export async function sendProperties(env: Env, props: Record<string, unknown>): Promise<void> {
	await authed(env, 'POST', `/v2.0/cloud/thing/${env.TUYA_DEVICE_ID}/shadow/properties/issue`, {
		body: { properties: JSON.stringify(props) },
	});
}

export interface LogEvent {
	code: string;
	value: string; // Tuya returns values as strings, e.g. "3960", "true"
	eventTime: number; // ms
}

/**
 * Property report history (oldest first) between start and end (ms).
 * Note: the live API returns `eventTime` (camelCase), not `event_time` as documented.
 */
export async function getReportLogs(env: Env, codes: string[], start: number, end: number, maxPages = 5): Promise<LogEvent[]> {
	const logs: LogEvent[] = [];
	let lastRowKey = '';
	for (let page = 0; page < maxPages; page++) {
		const r = await authed<{ logs?: Array<{ code: string; value: unknown; eventTime?: number; event_time?: number }>; has_more?: boolean; last_row_key?: string }>(
			env,
			'GET',
			`/v2.1/cloud/thing/${env.TUYA_DEVICE_ID}/report-logs`,
			{ query: { codes: codes.join(','), start_time: start, end_time: end, size: 100, last_row_key: lastRowKey } },
		);
		for (const l of r.logs ?? []) {
			const eventTime = Number(l.eventTime ?? l.event_time);
			if (Number.isFinite(eventTime)) logs.push({ code: l.code, value: String(l.value), eventTime });
		}
		if (!r.has_more || !r.last_row_key) return logs.sort((a, b) => a.eventTime - b.eventTime);
		lastRowKey = r.last_row_key;
	}
	throw new TuyaError(`Tuya report-logs: more than ${maxPages} pages between ${start} and ${end}`);
}
