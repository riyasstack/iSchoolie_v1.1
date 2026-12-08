import { Inject, Injectable, Module, type DynamicModule, type OnApplicationShutdown } from "@nestjs/common";
import { HealthController } from "./health/health.controller";
import { PROBES, type Probe } from "./infra/probes";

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
}

/**
 * The root module. Dependencies come in from outside (main.ts in production, fakes in tests), so
 * nothing here opens a connection by itself. Every provider is injected by an explicit token.
 */
@Module({})
export class AppModule {
  static register(deps: AppDeps): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController],
      providers: [
        { provide: PROBES, useValue: deps.probes },
        { provide: SHUTDOWN, useValue: deps.shutdown ?? [] },
        Shutdown,
      ],
    };
  }
}
