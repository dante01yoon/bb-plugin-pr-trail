import { describe, expect, it } from "vitest";
import { detectCreatedPullRequests, runsGhPrCreate } from "../src/detect.js";
import { parsePullRequestUrl } from "../src/pr-url.js";

const URL = "https://github.com/acme/widgets/pull/42";

function item(command: string, aggregatedOutput: string, exitCode: number | null = 0) {
  return { type: "commandExecution" as const, command, aggregatedOutput, exitCode };
}

describe("parsePullRequestUrl", () => {
  it("canonicalizes pull request URLs", () => {
    expect(parsePullRequestUrl("https://github.com/acme/widgets/pull/42/files?w=1")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "widgets",
      number: 42,
      url: URL,
    });
    expect(parsePullRequestUrl("https://GHE.example.com/a/b/pull/7")?.url).toBe("https://ghe.example.com/a/b/pull/7");
  });

  it("rejects issues, repos and malformed input", () => {
    for (const input of [
      "https://github.com/acme/widgets/issues/42",
      "https://github.com/acme/widgets",
      "https://github.com/acme/widgets/pull/0",
      "https://github.com/acme/widgets/pull/abc",
      "ftp://github.com/acme/widgets/pull/1",
      "not a url",
    ]) {
      expect(parsePullRequestUrl(input), input).toBeNull();
    }
  });
});

describe("runsGhPrCreate", () => {
  it.each([
    "gh pr create --fill",
    "cd repo && gh pr create --title x --body y",
    "bash -lc 'gh pr create --draft'",
    "git push -u origin HEAD; gh pr create -B main",
    "gh -R acme/widgets pr create --fill",
    "(gh pr create --fill)",
    'git commit -m "a" && gh pr create --body "b"',
    'gh pr create --title "Fix gh pr create parsing" --body "x"',
    "sh -c \"cd repo && gh pr create --fill\"",
  ])("matches %s", (command) => expect(runsGhPrCreate(command)).toBe(true));

  it.each([
    "gh pr view 42",
    "gh pr list",
    "echo use ghpr create",
    "my-gh pr create",
    "gh pr created",
    "grep 'pr create' notes.md",
    'echo "next: gh pr create --fill"',
    "git commit -m 'run gh pr create later'",
  ])("ignores %s", (command) => expect(runsGhPrCreate(command)).toBe(false));
});

describe("detectCreatedPullRequests", () => {
  it("takes the URL gh prints on its own line", () => {
    const output = `\nCreating pull request for feat into main in acme/widgets\n\n${URL}\n`;
    expect(detectCreatedPullRequests(item("gh pr create --fill", output)).map((r) => r.url)).toEqual([URL]);
  });

  it("ignores failed commands", () => {
    expect(detectCreatedPullRequests(item("gh pr create --fill", URL, 1))).toEqual([]);
    expect(detectCreatedPullRequests(item("gh pr create --fill", URL, null))).toEqual([]);
  });

  it("ignores URLs that share a line with other text", () => {
    const output = `a pull request for branch "feat" already exists:\n  see ${URL} for details`;
    expect(detectCreatedPullRequests(item("gh pr create --fill", output))).toEqual([]);
  });

  it("ignores URLs from commands that do not create a PR", () => {
    expect(detectCreatedPullRequests(item("gh pr view 42 --json url -q .url", URL))).toEqual([]);
    expect(detectCreatedPullRequests(item(`echo ${URL}`, URL))).toEqual([]);
  });

  it("ignores a quoted mention followed by gh pr view printing a URL", () => {
    const command = 'echo "remember to gh pr create" && gh pr view 42 --json url -q .url';
    expect(detectCreatedPullRequests(item(command, URL))).toEqual([]);
  });

  it("ignores pull request sub-pages and deduplicates", () => {
    const output = `${URL}/files\n${URL}\n${URL}/\n`;
    expect(detectCreatedPullRequests(item("gh pr create", output)).map((r) => r.url)).toEqual([URL]);
  });
});
