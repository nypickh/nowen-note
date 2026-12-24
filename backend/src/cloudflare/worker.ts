import { DurableObject } from "cloudflare:workers";
import { createDurableAttachmentStorage } from "./attachment-do";
import { setRuntimeAttachmentStorage } from "../services/attachment-runtime-storage";
export { AttachmentDO } from "./attachment-do";

/**
 * 生产入口：Worker 只负责路由，整个后端运行在唯一的 Durable Object「main」中。
 * 注意：不能静态 import 应用代码——JWT_SECRET 在模块加载时读取，
 * 必须先从 DO 存储取得（或首次生成）密钥，再动态加载应用。
 */
declare const __NOWEN_WORKER_VERSION__: string;

interface Env {
  NOWEN: DurableObjectNamespace;
  ASSETS: Fetcher;
  ATTACHMENTS: DurableObjectNamespace;
  ADMIN_PASSWORD?: string;
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export class NowenDO extends DurableObject<Env> {
  private app?: { fetch(request: Request): Response | Promise<Response> };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      if (!env.ATTACHMENTS) throw new Error("Missing ATTACHMENTS SQLite Durable Object binding");
      if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 8) {
        throw new Error("ADMIN_PASSWORD secret must contain at least 8 characters");
      }
      let secret = ctx.storage.kv.get<string>("jwt_secret");
      if (!secret) {
        secret = randomSecret();
        ctx.storage.kv.put("jwt_secret", secret);
      }
      const processEnv = (globalThis as { process: { env: Record<string, string | undefined> } }).process.env;
      processEnv.JWT_SECRET = secret;
      processEnv.NODE_ENV = "production";
      processEnv.NOWEN_APP_VERSION = __NOWEN_WORKER_VERSION__;
      processEnv.ADMIN_PASSWORD = env.ADMIN_PASSWORD;
      await import("./preload");
      setRuntimeAttachmentStorage(createDurableAttachmentStorage(env.ATTACHMENTS));
      const { bootWorkerRuntime, fetchApp, getWorkerBootStamp } = await import("./app");
      const bootStamp = getWorkerBootStamp(__NOWEN_WORKER_VERSION__);
      const initialized = ctx.storage.kv.get<string>("boot_schema_stamp") === bootStamp;
      const app = bootWorkerRuntime(ctx.storage, { skipBootstrap: initialized });
      if (!initialized) {
        ctx.storage.kv.put("boot_schema_stamp", bootStamp);
      }
      this.app = { fetch: request => fetchApp(app, request) };
    });
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.app!.fetch(request);
  }
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/ws") {
      return Response.json({ code: "REALTIME_UNAVAILABLE" }, { status: 501 });
    }
    if (pathname === "/api/health" && (request.method === "GET" || request.method === "HEAD")) {
      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
      }
      return Response.json(
        { status: "ok", service: "nowen-note", version: __NOWEN_WORKER_VERSION__ },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (pathname.startsWith("/api/")) {
      return env.NOWEN.get(env.NOWEN.idFromName("main")).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
