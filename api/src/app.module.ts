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

/**
 * The root module. Dependencies come in from outside (main.ts in production, fakes in tests), so
 * nothing here opens a connection by itself. Every provider is injected by an explicit token.
 */
@Module({})
export class AppModule {
  static register(deps: AppDeps): DynamicModule {
    const accounts = deps.accounts ? accountsParts(deps.accounts) : { controllers: [], providers: [] };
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
