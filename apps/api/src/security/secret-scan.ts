// Rejects input that contains AWS credentials. Such input is never stored or logged.
// The check returns only the kinds found, never the matched value, so the
// warning itself does not leak the secret.

export type SecretKind = "aws_access_key_id" | "aws_secret_access_key";

const PATTERNS: ReadonlyArray<{ kind: SecretKind; pattern: RegExp }> = [
  // Long-term (AKIA) and temporary (ASIA) access key IDs.
  { kind: "aws_access_key_id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  // Secret access key assigned to a known name.
  {
    kind: "aws_secret_access_key",
    pattern: /aws_secret_access_key\s*[=:]\s*["']?[A-Za-z0-9/+=]{40}\b/i,
  },
];

/** Returns the kinds of AWS secret found in `text`. Empty array means clean. */
export function findAwsSecretKinds(text: string): SecretKind[] {
  return PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ kind }) => kind);
}

export class SecretRejectedError extends Error {
  readonly code = "SECRET_REJECTED";
  constructor(readonly kinds: SecretKind[]) {
    super("Input contains AWS credentials and was rejected. Rotate the key and remove it from your input.");
  }
}

/** Throws if `text` contains AWS credentials. Call on every free-text input. */
export function assertNoAwsSecrets(text: string): void {
  const kinds = findAwsSecretKinds(text);
  if (kinds.length > 0) {
    throw new SecretRejectedError(kinds);
  }
}
