import { describe, expect, it } from 'vitest';
import { HttpError, parseVisitsQuery } from '../src/api';

const q = (s: string) => parseVisitsQuery(new URLSearchParams(s));

describe('parseVisitsQuery', () => {
	it('defaults to 50 valid visits', () => {
		expect(q('')).toEqual({ limit: 50, before: undefined, from: undefined, to: undefined, includeFlagged: false });
	});

	it('parses paging, range and include_flagged', () => {
		expect(q('limit=10&before=1795660336395&from=1&to=2&include_flagged=1')).toEqual({
			limit: 10,
			before: 1795660336395,
			from: 1,
			to: 2,
			includeFlagged: true,
		});
		expect(q('include_flagged=true').includeFlagged).toBe(true);
	});

	it.each(['limit=0', 'limit=201', 'limit=abc', 'before=-1', 'from=1.5', 'to=1e400'])('rejects %s with 400', (s) => {
		expect(() => q(s)).toThrow(HttpError);
		try {
			q(s);
		} catch (e) {
			expect((e as HttpError).status).toBe(400);
		}
	});
});
