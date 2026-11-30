import { env } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { saleorApp } from "@/lib/saleor-app";
import { appConfigRepoImpl } from "@/modules/app-config/repositories/app-config-repo-impl";
import {
  MAX_INTERNAL_BODY_BYTES,
  parseJsonObject,
  readCappedText,
  RequestTooLargeError,
} from "@/modules/internal-api/read-internal-body";
import {
  InternalRequestError,
  verifyInternalRequest,
} from "@/modules/internal-api/verify-internal-request";
import { getStripePostgresPool } from "@/modules/postgres/postgres";
import { createSaleorApiUrl } from "@/modules/saleor/saleor-api-url";
import { StoredPaymentCustomerCloser } from "@/modules/stored-payment-methods/customer-close";
import { StoredPaymentCustomerRepo } from "@/modules/stored-payment-methods/customer-repo";

const logger = createLogger("CustomerCloseReadinessRoute");
const NO_STORE = { "cache-control": "no-store" };

/** The purpose the readiness signature covers, so it cannot be replayed to `customer-close`. */
const SIGNED_PURPOSE = "customer-close-readiness";

/**
 * Account deletion: whether the Saleor user's Stripe customer can be closed now
 * (`StoredPaymentCustomerCloser.readiness`, D-250). The sync service's purge asks this before its
 * irreversible steps and goes ahead only on `clear` or `no_customer`. Read-only. Signed like
 * `customer-close`, with the purpose before the user ID: `X-Opie-Signature: v1=<HMAC-SHA256(
 * OPIE_INTERNAL_SECRET, "<timestamp>.customer-close-readiness:<saleor_user_id>.<saleor_api_url>")>`.
 * Answers 200 `{status: "clear" | "no_customer" | "pending", reason?}`; 400 when a field is missing,
 * the body is not a JSON object or `saleor_api_url` is invalid; 401 for a bad signature; 404 without
 * the installation; 413 for a body over 4 KiB; 502 when Stripe or the database fails (sync asks
 * again); 503 when the secret is not configured.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    if (!env.OPIE_INTERNAL_SECRET) {
      return Response.json(
        { error: "Internal customer close readiness is not configured" },
        { status: 503, headers: NO_STORE },
      );
    }
    const contentLength = Number(request.headers.get("content-length") ?? "0");

    if (Number.isFinite(contentLength) && contentLength > MAX_INTERNAL_BODY_BYTES) {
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
    const body = parseJsonObject(text);
    const rawSaleorApiUrl = typeof body.saleor_api_url === "string" ? body.saleor_api_url : "";
    const saleorUserId = typeof body.saleor_user_id === "string" ? body.saleor_user_id : "";

    if (!rawSaleorApiUrl || !saleorUserId) {
      return Response.json(
        { error: "saleor_api_url and saleor_user_id are required" },
        { status: 400, headers: NO_STORE },
      );
    }
    verifyInternalRequest({
      transactionId: `${SIGNED_PURPOSE}:${saleorUserId}`,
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
    const result = await closer.readiness({ saleorApiUrl, appId: authData.appId }, saleorUserId);

    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof InternalRequestError) {
      return Response.json({ error: error.message }, { status: 401, headers: NO_STORE });
    }
    // The error's class only: Stripe's messages can name the customer.
    logger.warn("Customer close readiness failed", {
      error: error instanceof Error ? error.name : "UnknownError",
    });

    return Response.json(
      { error: "Customer close readiness failed" },
      { status: 502, headers: NO_STORE },
    );
  }
}
