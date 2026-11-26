import { handleApi } from './api';
import { ingest } from './ingest';

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname === '/api' || pathname.startsWith('/api/')) return handleApi(request, env);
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
