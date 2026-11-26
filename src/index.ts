import { ingest } from './ingest';
import { getProperties } from './tuya';

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		// Temporary: unauthenticated, replaced by /api/* with a bearer token in the API step.
		if (url.pathname === '/status') {
			const props = await getProperties(env);
			return Response.json(props);
		}
		return new Response('Not found', { status: 404 });
	},

	async scheduled(controller: ScheduledController, env: Env): Promise<void> {
		try {
			const r = await ingest(env, controller.scheduledTime);
			console.log('ingest', r);
		} catch (e) {
			// Cursor is not advanced on failure, so the next run retries the same window.
			console.error('ingest failed', e);
			throw e;
		}
	},
} satisfies ExportedHandler<Env>;
