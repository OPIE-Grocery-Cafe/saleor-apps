import { PostgresAPL } from "@saleor/postgres-persistence";
import { describe, expect, it } from "vitest";

import { mockedSaleorAppId } from "@/__tests__/mocks/constants";
import { mockedSaleorApiUrl } from "@/__tests__/mocks/saleor-api-url";
import { getStripePostgresEncryptor, getStripePostgresPool } from "@/modules/postgres/postgres";
import { createSaleorApiUrl } from "@/modules/saleor/saleor-api-url";
import { StoredPaymentCustomerRepo } from "@/modules/stored-payment-methods/customer-repo";

const access = { appId: mockedSaleorAppId, saleorApiUrl: mockedSaleorApiUrl };
const otherAccess = {
  appId: "other-app-id",
  saleorApiUrl: createSaleorApiUrl("https://other.saleor.localhost:8000/graphql/")._unsafeUnwrap(),
};
const USER = "VXNlcjo0Mg==";
const OTHER_USER = "VXNlcjo0Mw==";

async function install(installation: typeof access = access) {
  const apl = new PostgresAPL(getStripePostgresPool(), "stripe", getStripePostgresEncryptor());

  await apl.set({
    appId: installation.appId,
    jwks: "{}",
    saleorApiUrl: installation.saleorApiUrl,
    token: "saleor-app-token",
  });
}

describe("StoredPaymentCustomerRepo.remove (PostgreSQL)", () => {
  const repo = () => new StoredPaymentCustomerRepo(getStripePostgresPool());

  it("removes the user's mapping to the customer", async () => {
    await install();
    await repo().put(access, USER, "cus_a");

    await repo().remove(access, USER, "cus_a");

    await expect(repo().get(access, USER)).resolves.toBeNull();
  });

  it("keeps a mapping to another customer made after the caller read this one", async () => {
    await install();
    await repo().put(access, USER, "cus_b");

    await repo().remove(access, USER, "cus_a");

    await expect(repo().get(access, USER)).resolves.toBe("cus_b");
  });

  it("resolves when there is no mapping, so a repeated call is safe", async () => {
    await install();
    await repo().put(access, USER, "cus_a");

    await repo().remove(access, USER, "cus_a");
    await expect(repo().remove(access, USER, "cus_a")).resolves.toBeUndefined();
    await expect(repo().get(access, USER)).resolves.toBeNull();
  });

  it("leaves another user's and another installation's mappings alone", async () => {
    await install();
    await install(otherAccess);
    await repo().put(access, USER, "cus_a");
    // One installation maps a Stripe customer to one user at most.
    await repo().put(access, OTHER_USER, "cus_c");
    await repo().put(otherAccess, USER, "cus_a");

    // Another user's customer, named with this user: nothing matches.
    await repo().remove(access, USER, "cus_c");
    await expect(repo().get(access, USER)).resolves.toBe("cus_a");
    await expect(repo().get(access, OTHER_USER)).resolves.toBe("cus_c");

    await repo().remove(access, USER, "cus_a");

    await expect(repo().get(access, USER)).resolves.toBeNull();
    await expect(repo().get(access, OTHER_USER)).resolves.toBe("cus_c");
    await expect(repo().get(otherAccess, USER)).resolves.toBe("cus_a");
  });
});
