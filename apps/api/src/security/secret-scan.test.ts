import { describe, expect, it } from "vitest";
import { assertNoAwsSecrets, findAwsSecretKinds, SecretRejectedError } from "./secret-scan";

// Fake credentials in the documented AWS example format. Not real keys.
const FAKE_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const FAKE_SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

describe("findAwsSecretKinds", () => {
  it("returns nothing for ordinary text", () => {
    expect(findAwsSecretKinds("Build a REST API for orders with DynamoDB")).toEqual([]);
  });

  it("detects an access key ID", () => {
    expect(findAwsSecretKinds(`use key ${FAKE_KEY_ID} please`)).toEqual(["aws_access_key_id"]);
  });

  it("detects a temporary ASIA key ID", () => {
    expect(findAwsSecretKinds("ASIAIOSFODNN7EXAMPLE")).toEqual(["aws_access_key_id"]);
  });

  it("detects a secret access key assignment", () => {
    expect(findAwsSecretKinds(`aws_secret_access_key = "${FAKE_SECRET}"`)).toEqual([
      "aws_secret_access_key",
    ]);
  });
});

describe("assertNoAwsSecrets", () => {
  it("throws SecretRejectedError without echoing the secret", () => {
    try {
      assertNoAwsSecrets(FAKE_KEY_ID);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(SecretRejectedError);
      expect((error as Error).message).not.toContain(FAKE_KEY_ID);
    }
  });

  it("passes clean input", () => {
    expect(() => assertNoAwsSecrets("Deploy a Lambda behind API Gateway")).not.toThrow();
  });
});
