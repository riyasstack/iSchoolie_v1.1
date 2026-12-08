import { BadRequestException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { z } from "zod";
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
      expect(e).toBeInstanceOf(BadRequestException);
      const body = (e as BadRequestException).getResponse() as { issues: { path: string }[] };
      expect(body.issues.map((i) => i.path).sort()).toEqual(["", "handle"]);
      expect(JSON.stringify(body)).not.toContain("hunter2-secret");
    }
  });
});
