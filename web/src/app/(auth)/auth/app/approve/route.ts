/** Sends the app its one-time sign-in code (POST only, same-origin). See src/server/auth/app-session.ts. */
import { NextResponse, type NextRequest } from "next/server";
import { allowedAppRedirect, createAppCode } from "@/server/auth/app-session";
import { resolveRequestContext } from "@/server/auth/context";
import { AppError } from "@/server/api/errors";
import { currentSessionId } from "@/server/auth/workos";

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!origin || !URL.canParse(origin) || new URL(origin).host !== host) return new NextResponse("Cross-site request rejected.", { status: 403 });
  const form = await req.formData();
  const to = String(form.get("redirect"));
  if (!allowedAppRedirect(to)) return new NextResponse("Unknown app.", { status: 400 });
  try {
    const code = await createAppCode(await resolveRequestContext(), String(form.get("challenge")), await currentSessionId(), to);
    return new NextResponse(null, { status: 303, headers: { location: `${to}?${new URLSearchParams({ code, state: String(form.get("state")) })}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  } catch (e) {
    if (e instanceof AppError) return new NextResponse(e.message, { status: e.status });
    throw e;
  }
}
