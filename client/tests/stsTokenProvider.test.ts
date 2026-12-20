import { describe, expect, test } from "vitest";
import { stsTokenProvider } from "../src/index.ts";

const fakeSts = () => {
  const inputs: any[] = [];
  let n = 0;
  return {
    inputs,
    client: {
      send: async (command: any) => {
        inputs.push(command.input);
        n += 1;
        return {
          WebIdentityToken: `token-${n}`,
          Expiration: new Date(clock.now + 300_000),
        };
      },
    } as any,
  };
};

const clock = { now: 1_000_000 };

describe("stsTokenProvider", () => {
  test("requests a token for the audience and caches it", async () => {
    const sts = fakeSts();
    const getToken = stsTokenProvider({
      stsClient: sts.client,
      now: () => clock.now,
    });

    expect(await getToken()).toBe("token-1");
    expect(await getToken()).toBe("token-1");
    expect(sts.inputs).toEqual([
      {
        Audience: ["human-review"],
        DurationSeconds: 300,
        SigningAlgorithm: "ES384",
      },
    ]);
  });

  test("refreshes within the margin before expiry", async () => {
    const sts = fakeSts();
    const getToken = stsTokenProvider({
      stsClient: sts.client,
      now: () => clock.now,
    });

    await getToken();
    clock.now += 239_000; // 61 s before expiry: still cached
    expect(await getToken()).toBe("token-1");
    clock.now += 2_000; // 59 s before expiry: refresh
    expect(await getToken()).toBe("token-2");
  });

  test("concurrent callers share one request", async () => {
    const sts = fakeSts();
    const getToken = stsTokenProvider({
      stsClient: sts.client,
      now: () => clock.now,
    });

    const tokens = await Promise.all([getToken(), getToken(), getToken()]);
    expect(tokens).toEqual(["token-1", "token-1", "token-1"]);
    expect(sts.inputs).toHaveLength(1);
  });

  test("a failure isn't cached", async () => {
    let fail = true;
    const getToken = stsTokenProvider({
      now: () => clock.now,
      stsClient: {
        send: async () => {
          if (fail) throw new Error("AccessDenied");
          return {
            WebIdentityToken: "ok",
            Expiration: new Date(clock.now + 300_000),
          };
        },
      } as any,
    });

    await expect(getToken()).rejects.toThrow("AccessDenied");
    fail = false;
    expect(await getToken()).toBe("ok");
  });
});
