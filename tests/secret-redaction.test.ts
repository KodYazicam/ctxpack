import { describe, expect, it } from "vitest";
import { findSecrets, isPlaceholderSecret, redactSecrets } from "../src/secrets.js";

function kinds(text: string): string[] {
  return findSecrets(text).map((hit) => hit.kind);
}

describe("secret redaction gaps", () => {
  it("redacts unquoted KEY=value for secret-named keys", () => {
    const text = "DB_PASSWORD=hunter2hunter2\n";
    expect(kinds(text)).toContain("env-secret");
    expect(redactSecrets(text).text).toBe("DB_PASSWORD=[REDACTED]\n");

    expect(redactSecrets("API_KEY=abcdef123456").text).toBe("API_KEY=[REDACTED]");
    expect(redactSecrets("GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaaaaaa").count).toBe(1);
    // Too short, quoted, or a placeholder is not a secret.
    expect(redactSecrets("DB_PASSWORD=short").text).toBe("DB_PASSWORD=short");
    expect(redactSecrets('DB_PASSWORD="hunter2hunter2"').text).toBe(
      'DB_PASSWORD="[REDACTED]"',
    );
    for (const placeholder of [
      "changeme",
      "your_password",
      "<your-password>",
      "${DB_PASSWORD}",
      "process.env.DB_PASSWORD",
      "xxxxxxxx",
    ]) {
      expect(redactSecrets(`DB_PASSWORD=${placeholder}`).text, placeholder).toBe(
        `DB_PASSWORD=${placeholder}`,
      );
    }
  });

  it("redacts quoted JSON and YAML keys", () => {
    expect(redactSecrets('{"password": "correct-horse-battery"}').text).toBe(
      '{"password": "[REDACTED]"}',
    );
    expect(redactSecrets('{"db_password": "correct-horse-battery"}').text).toBe(
      '{"db_password": "[REDACTED]"}',
    );
    expect(redactSecrets("password: 'correct-horse-battery'").text).toBe(
      "password: '[REDACTED]'",
    );
    expect(redactSecrets('client_secret: "correct-horse-battery"').text).toBe(
      'client_secret: "[REDACTED]"',
    );
  });

  it("redacts camelCase keys in code and YAML", () => {
    const cases: Array<[string, string]> = [
      ['const dbPassword = "supersecret123";', 'const dbPassword = "[REDACTED]";'],
      ['{ accessToken: "abcd1234efgh5678" }', '{ accessToken: "[REDACTED]" }'],
      ['clientSecret = "abcdefgh1234"', 'clientSecret = "[REDACTED]"'],
      ['stripeApiKey = "sk_test_abcdefgh1234"', 'stripeApiKey = "[REDACTED]"'],
      ['"dbPassword": "supersecret123"', '"dbPassword": "[REDACTED]"'],
      ["dbPassword: supersecret123", "dbPassword: [REDACTED]"],
      ['refreshToken: "abcd1234efgh5678"', 'refreshToken: "[REDACTED]"'],
    ];
    for (const [input, expected] of cases) {
      expect(redactSecrets(input).text, input).toBe(expected);
    }
  });

  it("leaves camelCase names that are not credentials alone", () => {
    for (const text of [
      'maxToken = "abcdefgh1234"',
      'nextPageToken = "abcdefgh1234"',
      'tokenizer = "abcdefgh1234"',
      'passwordHash = "abcdefgh1234"',
      'tokenCount = "abcdefgh1234"',
      'dbPassword = "changeme"', // placeholder
      'dbPassword = "short"', // below the 8-char floor
    ]) {
      expect(redactSecrets(text).text, text).toBe(text);
    }
  });

  it("redacts only the password of URL credentials", () => {
    const url = "postgres://admin:S3cretPassw0rd@db:5432/prod";
    expect(kinds(url)).toContain("url-password");
    expect(redactSecrets(url).text).toBe("postgres://admin:[REDACTED]@db:5432/prod");

    expect(redactSecrets("https://user:p%40ssw0rd@example.com/path").text).toBe(
      "https://user:[REDACTED]@example.com/path",
    );
    // No password, or a placeholder one: untouched.
    expect(redactSecrets("postgres://admin@db:5432/prod").text).toBe(
      "postgres://admin@db:5432/prod",
    );
    expect(redactSecrets("postgres://admin:${DB_PASSWORD}@db:5432/prod").text).toBe(
      "postgres://admin:${DB_PASSWORD}@db:5432/prod",
    );
  });

  it("redacts Authorization Basic and Bearer credentials", () => {
    expect(redactSecrets("Authorization: Bearer abcdefgh12345678").text).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactSecrets("authorization: Basic dXNlcjpwYXNzd29yZA==").text).toBe(
      "authorization: Basic [REDACTED]",
    );
    expect(redactSecrets('Authorization: "Bearer abcdefgh12345678"').text).toBe(
      'Authorization: "Bearer [REDACTED]"',
    );
    expect(redactSecrets("Authorization: Bearer ${TOKEN}").text).toBe(
      "Authorization: Bearer ${TOKEN}",
    );
    expect(redactSecrets("Authorization: Bearer process.env.TOKEN").text).toBe(
      "Authorization: Bearer process.env.TOKEN",
    );
  });

  it("redacts an unquoted assignment followed by more code", () => {
    const cases: Array<[string, string]> = [
      ["DB_PASSWORD=hunter2hunter2 npm start", "DB_PASSWORD=[REDACTED] npm start"],
      ["DB_PASSWORD=hunter2hunter2; npm start", "DB_PASSWORD=[REDACTED]; npm start"],
      ["DB_PASSWORD=hunter2hunter2 // rotate me", "DB_PASSWORD=[REDACTED] // rotate me"],
      ["API_KEY=abcdef123456 docker run", "API_KEY=[REDACTED] docker run"],
      ["export TOKEN=abcdef123456 && echo ok", "export TOKEN=[REDACTED] && echo ok"],
      ["{password: hunter2hunter2, user: admin}", "{password: [REDACTED], user: admin}"],
    ];
    for (const [input, expected] of cases) {
      expect(redactSecrets(input).text, input).toBe(expected);
    }
    // A call is an expression, not a literal value: the value stops before
    // "(" and is left alone.
    expect(redactSecrets("password=getPassword()").text).toBe("password=getPassword()");
  });

  it("redacts a compound assignment separator", () => {
    const cases: Array<[string, string]> = [
      ['API_KEY := "hunter2hunter2"', 'API_KEY := "[REDACTED]"'],
      ['API_KEY ?= "hunter2hunter2"', 'API_KEY ?= "[REDACTED]"'],
      ['TOKEN ::= "hunter2hunter2"', 'TOKEN ::= "[REDACTED]"'],
      ['password := "hunter2hunter2"', 'password := "[REDACTED]"'],
      ["password := hunter2hunter2", "password := [REDACTED]"],
      ['dbPassword := "hunter2hunter2"', 'dbPassword := "[REDACTED]"'],
      ["dbPassword ?= hunter2hunter2", "dbPassword ?= [REDACTED]"],
      [
        'AWS_SECRET_ACCESS_KEY := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
        "[REDACTED]",
      ],
    ];
    for (const [input, expected] of cases) {
      expect(redactSecrets(input).text, input).toBe(expected);
    }
    // The widened operator must not turn an expression or a placeholder into
    // a secret: only a literal value is redacted, exactly like `=`.
    for (const text of [
      "password := getPassword()",
      "token := computeToken(input)",
      'VERSION := "1.2.3"',
      'API_KEY := "changeme"',
    ]) {
      expect(redactSecrets(text).text, text).toBe(text);
    }
  });

  it("recognizes placeholders", () => {
    for (const value of [
      "",
      "   ",
      "changeme",
      "change_me",
      "placeholder",
      "example",
      "dummy",
      "redacted",
      "your_token",
      "<token>",
      "${TOKEN}",
      "process.env.TOKEN",
      "xxxx",
      "[REDACTED]",
      '"changeme"',
    ]) {
      expect(isPlaceholderSecret(value), value).toBe(true);
    }
    for (const value of ["hunter2hunter2", "correct-horse-battery", "dXNlcjpwYXNz"]) {
      expect(isPlaceholderSecret(value), value).toBe(false);
    }
  });

  it("stays linear on a long single-line file", () => {
    // A pathological line used to be rescanned from every offset: 32 KB took
    // about four seconds, so 100 KB took minutes. The bound is generous; a
    // quadratic scan misses it by an order of magnitude.
    const letters = "a".repeat(100_000);
    const dotted = "a.".repeat(50_000);
    const started = performance.now();
    expect(findSecrets(letters)).toEqual([]);
    expect(findSecrets(dotted)).toEqual([]);
    expect(redactSecrets(letters).count).toBe(0);
    expect(redactSecrets(dotted).count).toBe(0);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 120_000);

  it("stays linear on repeated key words without a separator", () => {
    // The unbounded run after the word was retried from every occurrence when
    // no `:`/`=` followed: this 450 KB line took minutes.
    const text = "password.".repeat(50_000);
    const started = performance.now();
    expect(findSecrets(text)).toEqual([]);
    expect(redactSecrets(text).count).toBe(0);
    // Generous on purpose: the suite runs 23 files in parallel, so a loaded
    // machine can be several times slower. The old retry-from-every-occurrence
    // code took minutes on this line, which this still catches.
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 120_000);

  it("still finds a key after a long run", () => {
    const line = "a.".repeat(50_000);
    expect(kinds(`${line}API_KEY=abcdef123456`)).toContain("env-secret");
    expect(redactSecrets(`${line}API_KEY=abcdef123456`).text.endsWith("API_KEY=[REDACTED]")).toBe(
      true,
    );
  });

  it("redacts a quoted value that contains a quote or an escape", () => {
    // The value ends at its matching quote, not at the first quote of any
    // kind: the other quote is ordinary content, and an escaped quote is not
    // the end. The old class excluded both quotes, so it missed the whole
    // value or stopped at the escape and left the tail in the output.
    const cases: Array<[string, string]> = [
      [`password = "it's-a-secret-value"`, `password = "[REDACTED]"`],
      [`password = 'ab"cd123456'`, `password = '[REDACTED]'`],
      [`dbPassword: "it's-a-secret"`, `dbPassword: "[REDACTED]"`],
      [`password: "abcdefgh\\"ijklmnop"`, `password: "[REDACTED]"`],
      [`dbPassword = "abcdefgh\\"ijklmnop"`, `dbPassword = "[REDACTED]"`],
      [`password: "a\\\\b\\"cd123456"`, `password: "[REDACTED]"`],
      [`DB_PASSWORD=ab'cd123456ef`, `DB_PASSWORD=[REDACTED]`],
      [`dbPassword=ab'cd123456ef`, `dbPassword=[REDACTED]`],
    ];
    for (const [input, expected] of cases) {
      expect(redactSecrets(input).text, input).toBe(expected);
    }
    // A value shorter than the floor stays alone when nothing follows it.
    expect(redactSecrets(`password: "short"`).text).toBe(`password: "short"`);
  });

  it("keeps findSecrets and redactSecrets consistent", () => {
    const samples = [
      "DB_PASSWORD=hunter2hunter2",
      '{"password": "correct-horse-battery"}',
      "postgres://admin:S3cretPassw0rd@db:5432/prod",
      "Authorization: Bearer abcdefgh12345678",
      "Authorization: Basic dXNlcjpwYXNzd29yZA==",
      "const key = 'sk-abcdefghijklmnopqrstuvwxyz1234567890ab';",
    ];
    for (const sample of samples) {
      const found = findSecrets(sample);
      const redacted = redactSecrets(sample);
      expect(found.length, sample).toBeGreaterThan(0);
      expect(redacted.count, sample).toBeGreaterThan(0);
    }
  });
});
