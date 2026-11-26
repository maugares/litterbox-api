import { Env, getProperties } from "./tuya";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/status") {
      const props = await getProperties(env);
      return Response.json(props);
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const props = await getProperties(env);
    console.log("Polled", props.length, "properties");
  },
} satisfies ExportedHandler<Env>;
