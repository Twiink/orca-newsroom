import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export interface AuthTokensConfig {
  readToken?: string;
  syncToken?: string;
  webhookToken?: string;
}

export type RequiredScope = "read" | "sync" | "webhook";

function safeCompare(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function extractBearerToken(request: FastifyRequest): string | null {
  const authHeader = request.headers["authorization"];
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : null;
  }
  const webhookHeader = request.headers["x-newsroom-webhook-token"];
  if (typeof webhookHeader === "string" && webhookHeader.trim().length > 0) {
    return webhookHeader.trim();
  }
  return null;
}

/**
 * 分级 Token 鉴权中间件：
 * - read 接口接受 readToken 或 syncToken
 * - sync（账本写入与租约）接口仅接受 syncToken（readToken 返回 403）
 * - webhook 接口仅接受独立的 webhookToken
 * 当对应 Token 均未配置时，仅适用于本地受控单机开发模式。
 */
export function createAuthGuard(tokens: AuthTokensConfig) {
  const hasApiAuth = Boolean(tokens.readToken || tokens.syncToken);

  return function requireScope(scope: RequiredScope) {
    return async function authPreHandler(
      request: FastifyRequest,
      reply: FastifyReply
    ): Promise<void> {
      if (scope === "webhook") {
        if (!tokens.webhookToken) {
          return reply.code(403).send({
            error: "webhook_not_configured",
            message: "Webhook token is not configured on newsroom-server"
          });
        }
        const provided = extractBearerToken(request);
        if (!provided || !safeCompare(provided, tokens.webhookToken)) {
          return reply.code(401).send({ error: "unauthorized", message: "Invalid webhook token" });
        }
        return;
      }

      if (!hasApiAuth) {
        return;
      }

      const provided = extractBearerToken(request);
      if (!provided) {
        return reply.code(401).send({ error: "unauthorized", message: "Missing bearer token" });
      }

      const isSync = Boolean(tokens.syncToken && safeCompare(provided, tokens.syncToken));
      const isRead = Boolean(tokens.readToken && safeCompare(provided, tokens.readToken));

      if (!isSync && !isRead) {
        return reply.code(401).send({ error: "unauthorized", message: "Invalid bearer token" });
      }

      if (scope === "sync" && !isSync) {
        return reply.code(403).send({
          error: "forbidden",
          message: "Read-only token is not permitted to mutate ledger or sync state"
        });
      }
    };
  };
}
