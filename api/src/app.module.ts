import { Inject, Injectable, Module, type DynamicModule, type OnApplicationShutdown } from "@nestjs/common";
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { EnvelopeInterceptor, ErrorFilter } from "./common/envelope";
import { AccessGuard } from "./auth/access";
import { HealthController } from "./health/health.controller";
import { PROBES, type Probe } from "./infra/probes";
import { AccountController, ConsentController, OnboardingController } from "./accounts/accounts.controller";
import { AccountsService } from "./accounts/accounts.service";
import { ConsentService } from "./accounts/consent.service";
import { AUTH_CONFIG, CLOCK, DB, WORKSPACE_ID } from "./app.tokens";
import { AuthController } from "./auth/auth.controller";
import { CoreRoutes } from "./social/routes/core.controller";
import { PostRoutes } from "./social/routes/posts.controller";
import { UserRoutes } from "./social/routes/users.controller";
import { MessageRoutes, SearchRoutes } from "./social/routes/search-messages.controller";
import { Runner } from "./social/scope";
import { CollectionRoutes } from "./social/routes/collections.controller";
import { MediaRoutes } from "./social/routes/media.controller";
import { STORAGE, type FileStorage } from "./social/storage";
import { InstitutionRoutes } from "./institutions/institutions.controller";
import { RateLimiter } from "./auth/rate-limit";
import { SessionService } from "./auth/sessions.service";
import { STORE, type KeyValueStore } from "./auth/store";
import { ViewerService } from "./auth/viewer";
import { WORKOS, type WorkosPort } from "./auth/workos";
import type { AuthConfig } from "./config/env";
import type { Db } from "./db/client";
import { DemoRoutes, type DemoWebConfig } from "./demo/demo.controller";
import { DEMO_CONFIG, DEMO_WEB, DemoService, SEED_DB, type DemoConfig } from "./demo/demo.service";

export const SHUTDOWN = Symbol("SHUTDOWN");

/** Closes connections (database pool, Valkey) when the app shuts down. */
@Injectable()
class Shutdown implements OnApplicationShutdown {
  constructor(@Inject(SHUTDOWN) private readonly steps: Array<() => Promise<unknown>>) {}
  async onApplicationShutdown() {
    await Promise.allSettled(this.steps.map((step) => step()));
  }
}

export interface AppDeps {
  probes: Probe[];
  /** Run on shutdown, e.g. closing the database pool. */
  shutdown?: Array<() => Promise<unknown>>;
  /** Sign-in and accounts. Left out by tests that only check the HTTP layer. */
  accounts?: AccountsDeps;
  /** Demo mode instead (APP_MODE=demo): fictional workspaces, no sign-in. Never with `accounts`. */
  demo?: DemoDeps;
}

export interface DemoDeps {
  /** The demo database as the app role (requests, with row-level security). */
  db: Db;
  /** The demo database as ischoolie_demo_seed (filling, resetting and deleting workspaces). */
  seedDb: Db;
  store: KeyValueStore;
  storage: FileStorage;
  config: DemoConfig;
  web: DemoWebConfig;
  clock?: () => number;
}

export interface AccountsDeps {
  auth: AuthConfig;
  db: Db;
  workspaceId: string;
  store: KeyValueStore;
  workos: WorkosPort;
  /** Defaults to Date.now. */
  clock?: () => number;
  /** Where uploaded files are kept (until Phase 5: the StoredObject table). */
  storage: FileStorage;
}

function accountsParts(deps: AccountsDeps): Pick<DynamicModule, "controllers" | "providers"> {
  return {
    controllers: [AuthController, OnboardingController, AccountController, ConsentController, CoreRoutes, PostRoutes, UserRoutes, SearchRoutes, MessageRoutes, CollectionRoutes, MediaRoutes, InstitutionRoutes],
    providers: [
      { provide: AUTH_CONFIG, useValue: deps.auth },
      { provide: DB, useValue: deps.db },
      { provide: WORKSPACE_ID, useValue: deps.workspaceId },
      { provide: STORE, useValue: deps.store },
      { provide: WORKOS, useValue: deps.workos },
      { provide: CLOCK, useValue: deps.clock ?? Date.now },
      { provide: STORAGE, useValue: deps.storage },
      RateLimiter,
      SessionService,
      ViewerService,
      AccountsService,
      ConsentService,
      Runner,
    ],
  };
}

/** The social and institution routes (same in both modes), plus the demo's own routes. */
function demoParts(deps: DemoDeps): Pick<DynamicModule, "controllers" | "providers"> {
  return {
    controllers: [DemoRoutes, CoreRoutes, PostRoutes, UserRoutes, SearchRoutes, MessageRoutes, CollectionRoutes, MediaRoutes, InstitutionRoutes],
    providers: [
      { provide: DB, useValue: deps.db },
      { provide: SEED_DB, useValue: deps.seedDb },
      { provide: STORE, useValue: deps.store },
      { provide: STORAGE, useValue: deps.storage },
      { provide: CLOCK, useValue: deps.clock ?? Date.now },
      { provide: DEMO_CONFIG, useValue: deps.config },
      { provide: DEMO_WEB, useValue: deps.web },
      RateLimiter,
      DemoService,
      Runner,
    ],
  };
}

/**
 * The root module. Dependencies come in from outside (main.ts in production, fakes in tests), so
 * nothing here opens a connection by itself. Every provider is injected by an explicit token.
 */
@Module({})
export class AppModule {
  static register(deps: AppDeps): DynamicModule {
    if (deps.accounts && deps.demo) throw new Error("Live and demo mode can't run in one process.");
    const accounts = deps.accounts ? accountsParts(deps.accounts) : deps.demo ? demoParts(deps.demo) : { controllers: [], providers: [] };
    return {
      module: AppModule,
      controllers: [HealthController, ...(accounts.controllers ?? [])],
      providers: [
        { provide: PROBES, useValue: deps.probes },
        { provide: SHUTDOWN, useValue: deps.shutdown ?? [] },
        Shutdown,
        { provide: APP_FILTER, useClass: ErrorFilter },
        { provide: APP_INTERCEPTOR, useClass: EnvelopeInterceptor },
        { provide: APP_GUARD, useClass: AccessGuard },
        ...(accounts.providers ?? []),
      ],
    };
  }
}
