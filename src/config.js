import "dotenv/config";

const requiredEnv = (key) => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required env var: ${key}`);
  return value;
};

const optionalEnv = (key, fallback) => process.env[key] ?? fallback;

export const config = {
  privateKey: requiredEnv("PRIVATE_KEY"),

  builder: {
    key: requiredEnv("POLY_BUILDER_API_KEY"),
    secret: requiredEnv("POLY_BUILDER_SECRET"),
    passphrase: requiredEnv("POLY_BUILDER_PASSPHRASE"),
  },

  userAddress: requiredEnv("POLY_USER_ADDRESS"),
  rpcUrl: requiredEnv("RPC_URL"),

  pollIntervalMs: Number(optionalEnv("POLL_INTERVAL_MS", "60000")),

  txStatus: {
    pollMs: Number(optionalEnv("TX_STATUS_POLL_MS", "5000")),
    maxPolls: Number(optionalEnv("TX_STATUS_MAX_POLLS", "36")),
  },

  relayerSubmitThrottle: {
    maxPerMinute: Number(optionalEnv("RELAYER_SUBMIT_MAX_PER_MINUTE", "20")),
    minIntervalMs: Number(optionalEnv("RELAYER_SUBMIT_MIN_INTERVAL_MS", "3000")),
  },

  lock: {
    // Prevent accidentally running multiple instances that spam /submit.
    enabled: optionalEnv("BOT_LOCK_ENABLED", "true").toLowerCase() !== "false",
    file: optionalEnv("BOT_LOCK_FILE", ".redeem-bot.lock"),
  },

  positions: {
    sizeThreshold: Number(optionalEnv("POSITIONS_SIZE_THRESHOLD", "1")),
    limit: Number(optionalEnv("POSITIONS_LIMIT", "100")),
    sortBy: optionalEnv("POSITIONS_SORT_BY", "TOKENS"),
    sortDirection: optionalEnv("POSITIONS_SORT_DIRECTION", "DESC"),
  },

  dataApiUrl: optionalEnv("POLY_DATA_API_URL", "https://data-api.polymarket.com"),
  relayerUrl: optionalEnv("RELAYER_URL", "https://relayer-v2.polymarket.com/"),
  relayerTxType: optionalEnv("RELAYER_TX_TYPE", "SAFE"),

  // PROXY tx gas is a single value for the whole batch.
  // We derive batch gas as: min(cap, perRedeem * redeemCount).
  proxyGasLimitPerRedeem: Number(optionalEnv("PROXY_GAS_LIMIT_PER_REDEEM", "153500")),
  proxyGasLimitCap: Number(optionalEnv("PROXY_GAS_LIMIT_CAP", "2000000")),


  ctfAddress: optionalEnv(
    "CTF_ADDRESS",
    "0x4d97dcd97ec945f40cf65f87097ace5ea0476045"
  ),
  collateralToken: optionalEnv(
    "COLLATERAL_TOKEN",
    "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174" // USDCe
  ),
};

if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs <= 0) {
  throw new Error(`Invalid POLL_INTERVAL_MS: ${process.env.POLL_INTERVAL_MS}`);
}

if (!Number.isFinite(config.txStatus.pollMs) || config.txStatus.pollMs < 1000) {
  throw new Error(`Invalid TX_STATUS_POLL_MS: ${process.env.TX_STATUS_POLL_MS}`);
}

if (!Number.isFinite(config.txStatus.maxPolls) || config.txStatus.maxPolls <= 0) {
  throw new Error(`Invalid TX_STATUS_MAX_POLLS: ${process.env.TX_STATUS_MAX_POLLS}`);
}

if (
  !Number.isFinite(config.proxyGasLimitPerRedeem) ||
  config.proxyGasLimitPerRedeem <= 0
) {
  throw new Error(
    `Invalid PROXY_GAS_LIMIT_PER_REDEEM: ${process.env.PROXY_GAS_LIMIT_PER_REDEEM}`
  );
}

if (!Number.isFinite(config.proxyGasLimitCap) || config.proxyGasLimitCap <= 0) {
  throw new Error(`Invalid PROXY_GAS_LIMIT_CAP: ${process.env.PROXY_GAS_LIMIT_CAP}`);
}

if (
  !Number.isFinite(config.relayerSubmitThrottle.maxPerMinute) ||
  config.relayerSubmitThrottle.maxPerMinute <= 0
) {
  throw new Error(
    `Invalid RELAYER_SUBMIT_MAX_PER_MINUTE: ${process.env.RELAYER_SUBMIT_MAX_PER_MINUTE}`
  );
}

if (
  !Number.isFinite(config.relayerSubmitThrottle.minIntervalMs) ||
  config.relayerSubmitThrottle.minIntervalMs < 0
) {
  throw new Error(
    `Invalid RELAYER_SUBMIT_MIN_INTERVAL_MS: ${process.env.RELAYER_SUBMIT_MIN_INTERVAL_MS}`
  );
}

if (!Number.isFinite(config.positions.sizeThreshold) || config.positions.sizeThreshold < 0) {
  throw new Error(
    `Invalid POSITIONS_SIZE_THRESHOLD: ${process.env.POSITIONS_SIZE_THRESHOLD}`
  );
}

if (!Number.isFinite(config.positions.limit) || config.positions.limit <= 0 || config.positions.limit > 500) {
  throw new Error(`Invalid POSITIONS_LIMIT: ${process.env.POSITIONS_LIMIT}`);
}

