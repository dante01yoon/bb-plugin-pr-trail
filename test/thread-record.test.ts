import { describe, expect, it } from "vitest";
import {
  EMPTY_RECORD,
  SCAN_MAX_PAGES,
  SCAN_PAGE_SIZE,
  addPr,
  removePr,
  scanEvents,
  type EventRow,
} from "../src/thread-record.js";

const A = "https://github.com/acme/widgets/pull/1";
const B = "https://github.com/acme/widgets/pull/2";

function command(seq: number, command: string, output: string, exitCode = 0): EventRow {
  return { seq, type: "item/completed", data: { item: { type: "commandExecution", command, aggregatedOutput: output, exitCode } } };
}

function message(seq: number): EventRow {
  return { seq, type: "item/completed", data: { item: { type: "agentMessage", text: A } } };
}

/** A fake `events.list` over a fixed history that records every afterSeq it was asked for. */
function history(rows: EventRow[]) {
  const calls: (number | null)[] = [];
  const listPage = async (afterSeq: number | null) => {
    calls.push(afterSeq);
    return rows.filter((row) => afterSeq === null || row.seq > afterSeq).slice(0, SCAN_PAGE_SIZE);
  };
  return { calls, listPage };
}

describe("scanEvents", () => {
  it("adds PRs from gh pr create and moves the cursor past everything read", async () => {
    const { listPage } = history([message(1), command(2, "gh pr create --fill", `${A}\n`), command(3, "ls", B)]);
    const result = await scanEvents(EMPTY_RECORD, listPage, 100);
    expect(result.added).toEqual([A]);
    expect(result.record.cursor).toBe(3);
    expect(result.record.prs).toEqual([{ url: A, source: "detected", addedAt: 100 }]);
    expect(result.more).toBe(false);
  });

  it("reads only events after the saved cursor", async () => {
    const rows = [command(2, "gh pr create", A), command(9, "gh pr create", B)];
    const { calls, listPage } = history(rows);
    const first = await scanEvents(EMPTY_RECORD, listPage, 1);
    const second = await scanEvents(first.record, listPage, 2);
    expect(calls).toEqual([null, 9]);
    expect(second.added).toEqual([]);
    expect(second.record).toBe(first.record);
  });

  it("marks an empty history as scanned", async () => {
    const result = await scanEvents(EMPTY_RECORD, history([]).listPage, 0);
    expect(result.record.cursor).toBe(0);
  });

  it("stops at the page budget and resumes from the cursor", async () => {
    const total = SCAN_PAGE_SIZE * SCAN_MAX_PAGES + 5;
    const rows = Array.from({ length: total }, (_, i) => message(i + 1));
    rows.push(command(total + 1, "gh pr create", A));
    const { listPage } = history(rows);
    const first = await scanEvents(EMPTY_RECORD, listPage, 0);
    expect(first.more).toBe(true);
    expect(first.record.cursor).toBe(SCAN_PAGE_SIZE * SCAN_MAX_PAGES);
    const second = await scanEvents(first.record, listPage, 0);
    expect(second.more).toBe(false);
    expect(second.added).toEqual([A]);
  });
});

describe("addPr and removePr", () => {
  it("keeps a removed PR out of detection but lets a person add it back", () => {
    const removed = removePr(addPr(EMPTY_RECORD, A, "detected", 1), A);
    expect(removed.prs).toEqual([]);
    expect(addPr(removed, A, "detected", 2)).toBe(removed);
    const readded = addPr(removed, A, "manual", 3);
    expect(readded.prs).toEqual([{ url: A, source: "manual", addedAt: 3 }]);
    expect(readded.removed).toEqual([]);
  });

  it("does not duplicate a PR that is already listed", () => {
    const once = addPr(EMPTY_RECORD, A, "detected", 1);
    expect(addPr(once, A, "manual", 2).prs).toHaveLength(1);
  });
});
