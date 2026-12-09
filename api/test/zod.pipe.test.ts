import { describe, expect, it } from "vitest";
import { z, ZodError } from "zod";
import { ZodPipe } from "../src/common/zod.pipe";

const pipe = new ZodPipe(z.strictObject({ handle: z.string().min(4).max(15) }));

describe("ZodPipe", () => {
  it("returns the parsed value", () => {
    expect(pipe.transform({ handle: "student_1" })).toEqual({ handle: "student_1" });
  });

  it("rejects invalid input with field paths, never the submitted values", () => {
    try {
      pipe.transform({ handle: "ab", password: "hunter2-secret" });
      expect.unreachable();
    } catch (e) {
      // common/envelope.ts turns this into 400 VALIDATION with these paths as details.
      expect(e).toBeInstanceOf(ZodError);
      const issues = (e as ZodError).issues.map((i) => ({ path: i.path.join("."), message: i.message }));
      expect(issues.map((i) => i.path).sort()).toEqual(["", "handle"]);
      expect(JSON.stringify(issues)).not.toContain("hunter2-secret");
    }
  });
});
