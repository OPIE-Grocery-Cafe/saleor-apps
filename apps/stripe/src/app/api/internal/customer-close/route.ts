import { env } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { saleorApp } from "@/lib/saleor-app";
import { appConfigRepoImpl } from "@/modules/app-config/repositories/app-config-repo-impl";
import {
  InternalRequestError,
  verifyInternalRequest,
} from "@/modules/internal-api/verify-internal-request";
import { getStripePostgresPool } from "@/modules/postgres/postgres";
import { createSaleorApiUrl } from "@/modules/saleor/saleor-api-url";
import { StoredPaymentCustomerCloser } from "@/modules/stored-payment-methods/customer-close";
import { StoredPaymentCustomerRepo } from "@/modules/stored-payment-methods/customer-repo";

const logger = createLogger("CustomerCloseRoute");
const MAX_REQUEST_BYTES = 4_096;
const NO_STORE = { "cache-control": "no-store" };

type CloseRequest = {
  saleor_api_url?: unknown;
  saleor_user_id?: unknown;
  request_id?: unknown;
};

class RequestTooLargeError extends Error {
  override name = "RequestTooLargeError";
}

/** The body as text, refusing it once more than `MAX_REQUEST_BYTES` arrive, whatever Content-Length says. */
async function readCappedText(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new RequestTooLargeError();
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** The JSON object in the text, or `{}` (every field missing) for invalid JSON or a non-object. */
function parseCloseRequest(text: string): CloseRequest {
  try {
    const value: unknown = JSON.parse(text);

    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as CloseRequest)
      : {};
  } catch {
    return {};
  }
}

/**
 * Account deletion: close the Saleor user's Stripe customer (`StoredPaymentCustomerCloser`). Called by
 * the sync service's purge, signed like the authorization-status lookup with the Saleor user ID in the
 * transaction ID's place: `X-Opie-Signature: v1=<HMAC-SHA256(OPIE_INTERNAL_SECRET,
 * "<timestamp>.<saleor_user_id>.<saleor_api_url>")>`. Answers 200 `{status: "closed" | "no_customer"
 * | "pending", reason?}`; 400 when a field is missing, the body is not a JSON object or
 * `saleor_api_url` is invalid; 401 for a bad signature; 404 without the installation; 413 for a body over
 * 4 KiB; 502 when Stripe or the database fails (sync retries); 503 when the secret is not configured.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    if (!env.OPIE_INTERNAL_SECRET) {
      return Response.json(
        { error: "Internal customer close is not configured" },
        { status: 503, headers: NO_STORE },
      );
    }
    const contentLength = Number(request.headers.get("content-length") ?? "0");

    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
      return Response.json({ error: "Request is too large" }, { status: 413, headers: NO_STORE });
    }
    let text: string;

    try {
      text = await readCappedText(request);
    } catch (error) {
      if (error instanceof RequestTooLargeError) {
        return Response.json({ error: "Request is too large" }, { status: 413, headers: NO_STORE });
      }
      throw error;
    }
    const body = parseCloseRequest(text);
    const rawSaleorApiUrl = typeof body.saleor_api_url === "string" ? body.saleor_api_url : "";
    const saleorUserId = typeof body.saleor_user_id === "string" ? body.saleor_user_id : "";
    const requestId = typeof body.request_id === "string" ? body.request_id : "";

    if (!rawSaleorApiUrl || !saleorUserId || !requestId) {
      return Response.json(
        { error: "saleor_api_url, saleor_user_id and request_id are required" },
        { status: 400, headers: NO_STORE },
      );
    }
    verifyInternalRequest({
      transactionId: saleorUserId,
      saleorApiUrl: rawSaleorApiUrl,
      headers: request.headers,
      secrets: [env.OPIE_INTERNAL_SECRET, env.OPIE_INTERNAL_PREVIOUS_SECRET].filter(
        (secret): secret is string => Boolean(secret),
      ),
    });
    const saleorApiUrlResult = createSaleorApiUrl(rawSaleorApiUrl);

    if (saleorApiUrlResult.isErr()) {
      return Response.json(
        { error: "saleor_api_url is invalid" },
        { status: 400, headers: NO_STORE },
      );
    }
    const saleorApiUrl = saleorApiUrlResult.value;
    const authData = await saleorApp.apl.get(saleorApiUrl);

    if (!authData) {
      return Response.json(
        { error: "Saleor installation not found" },
        { status: 404, headers: NO_STORE },
      );
    }
    const closer = new StoredPaymentCustomerCloser({
      appConfigRepo: appConfigRepoImpl,
      customerRepo: new StoredPaymentCustomerRepo(getStripePostgresPool()),
    });
    const result = await closer.close(
      { saleorApiUrl, appId: authData.appId },
      saleorUserId,
      requestId,
    );

    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof InternalRequestError) {
      return Response.json({ error: error.message }, { status: 401, headers: NO_STORE });
    }
    // The error's class only: Stripe's messages can name the customer.
    logger.warn("Customer close failed", {
      error: error instanceof Error ? error.name : "UnknownError",
    });

    return Response.json({ error: "Customer close failed" }, { status: 502, headers: NO_STORE });
  }
}
