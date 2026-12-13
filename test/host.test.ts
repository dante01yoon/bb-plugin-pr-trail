import { describe, expect, it } from "vitest";
import { ghEnv } from "../host.js";

describe("ghEnv", () => {
  const env = { PATH: "/bin", GH_ENTERPRISE_TOKEN: "a-token", GITHUB_ENTERPRISE_TOKEN: "a-token", GH_HOST: "ghe.a.example" };

  it("keeps the Enterprise token for the host GH_HOST names", () => {
    expect(ghEnv("ghe.a.example", env).GH_ENTERPRISE_TOKEN).toBe("a-token");
  });

  it("drops the Enterprise token for any other Enterprise host", () => {
    const next = ghEnv("ghe.b.example", env);
    expect(next.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(next.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
    expect(next.GH_PROMPT_DISABLED).toBe("1");
  });
});
