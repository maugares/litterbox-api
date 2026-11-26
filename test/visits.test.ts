import { describe, expect, it } from 'vitest';
import realDay from './fixtures/report-logs-2026-11-26.json';
import { deriveCleanings, deriveParts, deriveVisits, type Config, type Event } from '../src/visits';

const cfg: Config = { minWeightG: 3000, cleanGraceMs: 5 * 60_000, mergeGapMs: 10_000 };

// Helper: build a visit's events like the device reports them.
function visitEvents(enter: number, exit: number, weightG: number, durationS = Math.round((exit - enter) / 1000)): Event[] {
	return [
		{ code: 'monitoring', value: 'true', eventTime: enter },
		{ code: 'monitoring', value: 'false', eventTime: exit },
		{ code: 'cat_weight', value: String(weightG), eventTime: exit + 5 },
		{ code: 'excretion_time_day', value: String(durationS), eventTime: exit + 105 },
	];
}
const clean = (start: number, end?: number): Event[] => [
	{ code: 'Clean', value: 'true', eventTime: start },
	...(end === undefined ? [] : [{ code: 'Clean', value: 'false', eventTime: end }]),
];

describe('real device data, 2026-11-26', () => {
	const { visits, cleanings } = deriveVisits(realDay as Event[], cfg);

	it('finds two cleaning cycles', () => {
		expect(cleanings).toHaveLength(2);
		expect(cleanings.every((c) => c.endedAt !== null)).toBe(true);
	});

	it('merges the back-to-back visits, keeps re-entries separate, ignores the peek', () => {
		expect(visits.map((v) => [v.weightG, v.durationS, v.parts, v.flag])).toEqual([
			[3965, 137, 2, null], // 3960 g/57 s + 3970 g/80 s, 5 s apart; the 5 s outside is not counted
			[1810, 16, 1, 'low_weight'], // half-entry 7 s later: never merged
			[3940, 144, 1, null], // the 9 s peek before it produced no visit
			[1910, 11, 1, 'low_weight'],
		]);
	});

	it('uses the enter time of the first part and exit of the last part', () => {
		const merged = visits[0];
		expect(merged.startedAt).toBe(1795660336395); // 03:32:16 monitoring=true
		expect(merged.endedAt).toBe(1795660478855); // 03:34:38 cat_weight
	});
});

describe('merging', () => {
	it('does not merge valid visits more than mergeGap apart', () => {
		const ev = [...visitEvents(0, 60_000, 4000), ...visitEvents(71_000, 120_000, 4000)];
		expect(deriveVisits(ev, cfg).visits.map((v) => v.parts)).toEqual([1, 1]);
	});

	it('does not merge a valid visit into a preceding low reading', () => {
		const ev = [...visitEvents(0, 10_000, 1800), ...visitEvents(15_000, 80_000, 4000)];
		expect(deriveVisits(ev, cfg).visits.map((v) => v.flag)).toEqual(['low_weight', null]);
	});
});

describe('cleaning flag', () => {
	const start = 1_000_000;
	const end = start + 270_000;

	it.each([
		['during the cycle', start + 60_000, null],
		['overlapping the start', start - 30_000, null],
		['within the grace period after', end + 60_000, null],
		['well after the grace period', end + 10 * 60_000, 'valid'],
		['before the cycle', start - 5 * 60_000, 'valid'],
	])('visit %s', (_label, enter, expectValid) => {
		const ev = [...clean(start, end), ...visitEvents(enter, enter + 40_000, 4000)];
		const [v] = deriveVisits(ev, cfg).visits;
		expect(v.flag).toBe(expectValid === 'valid' ? null : 'cleaning');
	});

	it('flags visits after a cycle that is still running', () => {
		const ev = [...clean(start), ...visitEvents(start + 3_600_000, start + 3_640_000, 4000)];
		expect(deriveVisits(ev, cfg).visits[0].flag).toBe('cleaning');
	});

	it('combines low weight and cleaning flags', () => {
		const ev = [...clean(start, end), ...visitEvents(start + 10_000, start + 20_000, 1500)];
		expect(deriveVisits(ev, cfg).visits[0].flag).toBe('low_weight,cleaning');
	});
});

describe('edge cases', () => {
	it('skips a Clean=false whose start is outside the events', () => {
		expect(deriveCleanings([{ code: 'Clean', value: 'false', eventTime: 5 }])).toEqual([]);
	});

	it('falls back to monitoring span when the duration report is missing', () => {
		const ev = visitEvents(0, 42_000, 4000).filter((e) => e.code !== 'excretion_time_day');
		expect(deriveParts(ev)[0].durationS).toBe(42);
	});

	it('derives the start from the duration when monitoring=true is missing', () => {
		const ev = visitEvents(0, 42_000, 4000).filter((e) => !(e.code === 'monitoring' && e.value === 'true'));
		expect(deriveParts(ev)[0].startedAt).toBe(42_005 - 42_000);
	});
});
