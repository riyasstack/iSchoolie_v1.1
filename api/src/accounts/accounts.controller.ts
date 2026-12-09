/**
 * /v1/onboarding, /v1/account/age and /v1/consent. Each route checks the viewer's stage on the
 * server first (rule 2); the database's row-level security checks again underneath.
 */
import { Body, Controller, Get, HttpCode, Inject, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { ZodPipe } from "../common/zod.pipe";
import { ViewerService } from "../auth/viewer";
import { Allow } from "../auth/access";
import { ADULT_AGE } from "./age";
import { AccountsService } from "./accounts.service";
import { ConsentService, RELATIONSHIPS } from "./consent.service";

const birthDate = z.string().max(10);
const onboardingBody = z.strictObject({ handle: z.string().min(1).max(30), displayName: z.string().max(100), birthDate });
const handleQuery = z.strictObject({ handle: z.string().max(30).default("") });
const ageBody = z.strictObject({ birthDate });
const acceptBody = z.strictObject({ code: z.string().min(12).max(20), relationship: z.enum(RELATIONSHIPS) });
const withdrawBody = z.strictObject({ childId: z.string().min(1).max(64) });

@Controller("onboarding")
@Allow("public")
export class OnboardingController {
  constructor(
    @Inject(ViewerService) private readonly viewers: ViewerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
  ) {}

  /** What the onboarding form starts with. */
  @Get()
  async get(@Req() req: Request) {
    const v = await this.viewers.require(req, "onboarding");
    return { email: v.session.email, emailVerified: v.session.emailVerified, suggestion: { displayName: v.session.name, handle: "" } };
  }

  @Get("handle")
  async handle(@Req() req: Request, @Query(new ZodPipe(handleQuery)) q: z.output<typeof handleQuery>) {
    await this.viewers.require(req, "onboarding");
    return this.accounts.handleAvailable(q.handle);
  }

  @Post()
  async create(@Req() req: Request, @Body(new ZodPipe(onboardingBody)) body: z.output<typeof onboardingBody>) {
    const v = await this.viewers.require(req, "onboarding");
    return this.accounts.onboard(v, body);
  }
}

@Controller("account")
@Allow("public")
export class AccountController {
  constructor(
    @Inject(ViewerService) private readonly viewers: ViewerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
  ) {}

  @Post("age")
  @HttpCode(200)
  async age(@Req() req: Request, @Body(new ZodPipe(ageBody)) body: z.output<typeof ageBody>) {
    const v = await this.viewers.require(req, "needs_age");
    return this.accounts.recordAge(v.profile.id, body.birthDate);
  }
}

@Controller("consent")
@Allow("public")
export class ConsentController {
  constructor(
    @Inject(ViewerService) private readonly viewers: ViewerService,
    @Inject(ConsentService) private readonly consent: ConsentService,
  ) {}

  @Get()
  async overview(@Req() req: Request) {
    const v = await this.viewers.require(req, "locked", "member");
    return this.consent.overview(v.profile.id, v.profile.age !== null && v.profile.age < ADULT_AGE);
  }

  /** A locked member (13-17) makes a code for their parent or guardian. */
  @Post("code")
  async code(@Req() req: Request) {
    const v = await this.viewers.require(req, "locked");
    return this.consent.createCode(v.profile.id);
  }

  /** An adult member enters a child's code. */
  @Post("accept")
  @HttpCode(200)
  async accept(@Req() req: Request, @Body(new ZodPipe(acceptBody)) body: z.output<typeof acceptBody>) {
    const v = await this.viewers.member(req);
    return this.consent.accept(v, body.code, body.relationship);
  }

  @Post("withdraw")
  @HttpCode(200)
  async withdraw(@Req() req: Request, @Body(new ZodPipe(withdrawBody)) body: z.output<typeof withdrawBody>) {
    const v = await this.viewers.member(req);
    return this.consent.withdraw(v.profile.id, body.childId);
  }
}
