export interface Env {
    TUYA_ACCESS_ID: string;
    TUYA_ACCESS_SECRET: string;
    TUYA_DEVICE_ID: string;
    TUYA_BASE_URL: string;
  }

  const enc = new TextEncoder();
  const toHex = (buf: ArrayBuffer) =>
    [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

  async function sha256(text: string): Promise<string> {
    return toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  }

  async function hmacSha256(secret: string, message: string): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(message))).toUpperCase();
  }

  async function tuyaRequest<T>(
    env: Env, method: "GET" | "POST", path: string, body?: unknown, accessToken = ""
  ): Promise<T> {
    const t = Date.now().toString();
    const bodyText = body ? JSON.stringify(body) : "";
    const stringToSign = [method, await sha256(bodyText), "", path].join("\n");
    const sign = await hmacSha256(
      env.TUYA_ACCESS_SECRET, env.TUYA_ACCESS_ID + accessToken + t + stringToSign
    );

    const res = await fetch(env.TUYA_BASE_URL + path, {
      method,
      headers: {
        client_id: env.TUYA_ACCESS_ID,
        sign,
        t,
        sign_method: "HMAC-SHA256",
        access_token: accessToken,
        "Content-Type": "application/json",
      },
      body: bodyText || undefined,
    });

    const json = (await res.json()) as { success: boolean; result: T; msg?: string; code?: number };
    if (!json.success) throw new Error(`Tuya error ${json.code}: ${json.msg}`);
    return json.result;
  }

  async function getToken(env: Env): Promise<string> {
    const result = await tuyaRequest<{ access_token: string }>(env, "GET", "/v1.0/token?grant_type=1");
    return result.access_token;
  }

  export interface Property {
    code: string;
    value: unknown;
    time: number;
  }

  export async function getProperties(env: Env): Promise<Property[]> {
    const token = await getToken(env);
    const result = await tuyaRequest<{ properties: Property[] }>(
      env, "GET", `/v2.0/cloud/thing/${env.TUYA_DEVICE_ID}/shadow/properties`, undefined, token
    );
    return result.properties;
  }

  export async function sendProperties(env: Env, props: Record<string, unknown>): Promise<void> {
    const token = await getToken(env);
    await tuyaRequest(
      env, "POST", `/v2.0/cloud/thing/${env.TUYA_DEVICE_ID}/shadow/properties/issue`,
      { properties: JSON.stringify(props) }, token
    );
  }
