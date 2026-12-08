/**
 * Validates a route's input (body, query or a parameter) with a Zod schema, usually one from
 * shared/ so the app and the API agree on the rules. Unknown fields are rejected by the schemas
 * themselves (z.strictObject). Failures answer 400 with the field paths and messages, never the
 * submitted values.
 *
 *   @Post() create(@Body(new ZodPipe(createPostSchema)) body: CreatePost) { … }
 */
import { BadRequestException, type PipeTransform } from "@nestjs/common";
import type { z } from "zod";

export class ZodPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.output<S> {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    throw new BadRequestException({
      statusCode: 400,
      message: "Invalid request.",
      issues: result.error.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
}
