// Cron pipeline: pull new Tuya report logs, store them, re-derive visits/cleanings.
import { getReportLogs } from './tuya';
import { deriveVisits, type Config, type Event } from './visits';

const CODES = ['monitoring', 'cat_weight', 'excretion_time_day', 'Clean'];
const OVERLAP_MS = 10 * 60_000; // re-read the last 10 min: logs can show up late
const MAX_WINDOW_MS = 6 * 3_600_000; // catch up after downtime in 6 h chunks
const INITIAL_BACKFILL_MS = 24 * 3_600_000;
const REDERIVE_BEFORE_MS = 30 * 60_000; // visits this far before the earliest new event are re-derived
const CONTEXT_MS = 60 * 60_000; // extra events loaded so open cleanings/visits are seen whole

export function configFrom(env: Env): Config {
	return {
		minWeightG: Number(env.MIN_WEIGHT_G),
		cleanGraceMs: Number(env.CLEAN_GRACE_MIN) * 60_000,
		mergeGapMs: Number(env.MERGE_GAP_S) * 1000,
	};
}

export interface IngestResult {
	fetched: number;
	newEvents: number;
	visitsWritten: number;
	cursor: number;
}

export async function ingest(env: Env, now = Date.now()): Promise<IngestResult> {
	const db = env.DB;
	const cursorRow = await db.prepare(`SELECT value FROM meta WHERE key = 'cursor'`).first<{ value: string }>();
	const cursor = cursorRow ? Number(cursorRow.value) : now - INITIAL_BACKFILL_MS;
	const start = cursor - OVERLAP_MS;
	const end = Math.min(now, start + MAX_WINDOW_MS);

	const logs = await getReportLogs(env, CODES, start, end);

	// 1. Store raw events; INSERT OR IGNORE makes the overlap idempotent.
	const inserted = logs.length
		? await db.batch(
				logs.map((l) => db.prepare(`INSERT OR IGNORE INTO events (code, event_time, value) VALUES (?1, ?2, ?3)`).bind(l.code, l.eventTime, l.value)),
			)
		: [];
	const newTimes = logs.filter((_, i) => inserted[i].meta.changes > 0).map((l) => l.eventTime);
	const setCursor = db.prepare(`INSERT INTO meta (key, value) VALUES ('cursor', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(String(end));

	if (newTimes.length === 0) {
		await setCursor.run();
		return { fetched: logs.length, newEvents: 0, visitsWritten: 0, cursor: end };
	}

	// 2. Re-derive visits and cleanings around the new events.
	const from = Math.min(...newTimes) - REDERIVE_BEFORE_MS;
	const ctxFrom = from - CONTEXT_MS;
	const { results: events } = await db
		.prepare(`SELECT code, value, event_time AS eventTime FROM events WHERE event_time >= ?1 ORDER BY event_time`)
		.bind(ctxFrom)
		.all<Event>();
	const { visits, cleanings } = deriveVisits(events, configFrom(env));
	const newVisits = visits.filter((v) => v.startedAt >= from);

	// 3. Replace derived rows in one atomic batch, together with the cursor.
	await db.batch([
		db.prepare(`DELETE FROM visits WHERE started_at >= ?1`).bind(from),
		...newVisits.map((v) =>
			db
				.prepare(`INSERT INTO visits (started_at, ended_at, weight_g, duration_s, parts, flag) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
				.bind(v.startedAt, v.endedAt, v.weightG, v.durationS, v.parts, v.flag),
		),
		db.prepare(`DELETE FROM cleanings WHERE started_at >= ?1`).bind(ctxFrom),
		...cleanings.map((c) => db.prepare(`INSERT INTO cleanings (started_at, ended_at) VALUES (?1, ?2)`).bind(c.startedAt, c.endedAt)),
		setCursor,
	]);

	return { fetched: logs.length, newEvents: newTimes.length, visitsWritten: newVisits.length, cursor: end };
}
