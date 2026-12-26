import { logger } from "./lib/logger";
import {
  WorkerConfigurationError,
  processDueCampaigns,
} from "./lib/worker";
import {
  getRequiredSecretStatus,
  WORKER_REQUIRED_SECRET_NAMES,
} from "./lib/config-diagnostics";
import { getTechnicalError } from "./lib/technical-error";
import { readWorkerBuildIdentity } from "./lib/worker-build";

async function main(): Promise<void> {
  const workerStartedAt = Date.now();
  try {
    logger.info(
      { process: "worker", ...readWorkerBuildIdentity(new URL(import.meta.url)) },
      "AmoConecta worker runtime build identity",
    );
  } catch (error) {
    logger.warn(
      { process: "worker", technicalError: getTechnicalError(error) },
      "AmoConecta worker build identity unavailable; source commit cannot be confirmed",
    );
  }
  logger.info(
    {
      process: "worker",
      requiredSecrets: getRequiredSecretStatus(WORKER_REQUIRED_SECRET_NAMES),
    },
    "AmoConecta worker required Secrets check",
  );
  const processed = await processDueCampaigns();
  logger.info(
    { processed, durationMs: Math.max(0, Date.now() - workerStartedAt) },
    "AmoConecta worker finished",
  );
}

main().catch((error) => {
  if (error instanceof WorkerConfigurationError) {
    logger.error({ message: error.message }, "AmoConecta worker configuration error");
  } else {
    logger.error(
      { technicalError: getTechnicalError(error) },
      "AmoConecta worker failed",
    );
  }
  process.exitCode = 1;
});
