// Pure visit/cleaning derivation from raw Tuya report-log events.
// No Worker imports, so it can be unit-tested in plain Node.
//
// Observed device behaviour (2026-11-26):
//   monitoring=true (cat enters) … monitoring=false (cat leaves)
//   → cat_weight (grams) within ~5 ms → excretion_time_day (seconds inside) ~100 ms later.
//   A short monitoring true/false without a weight report is a peek and is ignored.
//   Clean=true … Clean=false brackets a cleaning cycle (~4.5 min).

export interface Event {
	code: string;
	value: string;
	eventTime: number; // ms
}

export interface Config {
	minWeightG: number; // readings below this are flagged 'low_weight'
	cleanGraceMs: number; // visits overlapping [cleaning start, end + grace] are flagged 'cleaning'
	mergeGapMs: number; // valid parts at most this far apart are merged into one visit
}

/** One in-and-out of the box, as reported by the device. */
export interface Part {
	startedAt: number;
	endedAt: number;
	weightG: number;
	durationS: number;
}

export interface Visit extends Part {
	parts: number;
	flag: string | null;
}

export interface Cleaning {
	startedAt: number;
	endedAt: number | null; // null while still running
}

const DURATION_WINDOW_MS = 2_000; // excretion_time_day arrives ~100 ms after cat_weight

export function deriveParts(events: Event[]): Part[] {
	const sorted = [...events].sort((a, b) => a.eventTime - b.eventTime);
	const parts: Part[] = [];
	let enteredAt: number | undefined;
	for (let i = 0; i < sorted.length; i++) {
		const e = sorted[i];
		if (e.code === 'monitoring' && e.value === 'true') enteredAt = e.eventTime;
		if (e.code !== 'cat_weight') continue;

		const weightG = Number(e.value);
		if (!Number.isFinite(weightG)) continue;
		const durEvent = sorted
			.slice(i + 1)
			.find((d) => d.code === 'excretion_time_day' && d.eventTime - e.eventTime <= DURATION_WINDOW_MS);
		const reportedS = durEvent ? Number(durEvent.value) : NaN;

		let startedAt: number;
		if (enteredAt !== undefined) startedAt = enteredAt;
		else if (Number.isFinite(reportedS)) startedAt = e.eventTime - reportedS * 1000;
		else startedAt = e.eventTime;
		const durationS = Number.isFinite(reportedS) ? reportedS : Math.round((e.eventTime - startedAt) / 1000);

		parts.push({ startedAt, endedAt: e.eventTime, weightG, durationS });
		enteredAt = undefined;
	}
	return parts;
}

export function deriveCleanings(events: Event[]): Cleaning[] {
	const cleanings: Cleaning[] = [];
	let open: Cleaning | undefined;
	for (const e of [...events].sort((a, b) => a.eventTime - b.eventTime)) {
		if (e.code !== 'Clean') continue;
		if (e.value === 'true' && !open) {
			open = { startedAt: e.eventTime, endedAt: null };
			cleanings.push(open);
		} else if (e.value === 'false' && open) {
			open.endedAt = e.eventTime;
			open = undefined;
		}
		// A 'false' without a preceding 'true' belongs to a cycle that started before these events: skip it.
	}
	return cleanings;
}

export function mergeParts(parts: Part[], cfg: Config): Visit[] {
	const visits: (Visit & { weightSum: number })[] = [];
	for (const p of [...parts].sort((a, b) => a.startedAt - b.startedAt)) {
		const prev = visits.at(-1);
		const valid = p.weightG >= cfg.minWeightG;
		if (prev && valid && prev.weightG >= cfg.minWeightG && p.startedAt - prev.endedAt <= cfg.mergeGapMs) {
			prev.endedAt = p.endedAt;
			prev.durationS += p.durationS; // time inside only; the gap is not counted
			prev.parts += 1;
			prev.weightSum += p.weightG;
			prev.weightG = Math.round(prev.weightSum / prev.parts);
		} else {
			visits.push({ ...p, parts: 1, flag: null, weightSum: p.weightG });
		}
	}
	return visits.map(({ weightSum: _, ...v }) => v);
}

export function flagVisit(v: Part, cleanings: Cleaning[], cfg: Config): string | null {
	const flags: string[] = [];
	if (v.weightG < cfg.minWeightG) flags.push('low_weight');
	const duringCleaning = cleanings.some(
		(c) => v.endedAt >= c.startedAt && v.startedAt <= (c.endedAt ?? Number.POSITIVE_INFINITY) + cfg.cleanGraceMs,
	);
	if (duringCleaning) flags.push('cleaning');
	return flags.length ? flags.join(',') : null;
}

export function deriveVisits(events: Event[], cfg: Config): { visits: Visit[]; cleanings: Cleaning[] } {
	const cleanings = deriveCleanings(events);
	const visits = mergeParts(deriveParts(events), cfg).map((v) => ({ ...v, flag: flagVisit(v, cleanings, cfg) }));
	return { visits, cleanings };
}
