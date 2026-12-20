import { type AwilixContainer, createContainer, InjectionMode } from "awilix";
import type { ExpireCradle } from "./Cradle.ts";
import { coreRegistrations } from "./coreRegistrations.ts";

/**
 * Builds the root container for the expire handler. Core only: no access
 * config, auth or Express, so the handler needs no SSM parameter.
 */
export const buildExpireContainer = (): AwilixContainer<ExpireCradle> => {
  const container = createContainer<ExpireCradle>({
    injectionMode: InjectionMode.PROXY,
    strict: true,
  });
  container.register(coreRegistrations());
  return container;
};

export default buildExpireContainer;
