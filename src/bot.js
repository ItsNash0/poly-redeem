import { config } from "./config.js";
import fs from "node:fs";
import { getRedeemablePositions } from "./polymarketDataApi.js";
import {
  createRelayerClient,
  ensureWalletDeployed,
  buildCtfRedeemTxn,
  submitTransactions,
} from "./relayer.js";
import {
  encodeAbiParameters,
  encodePacked,
  getCreate2Address,
  keccak256,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  PROXY_INIT_CODE_HASH,
  SAFE_INIT_CODE_HASH,
} from "@polymarket/builder-relayer-client/dist/constants/index.js";

function nowIso() {
  return new Date().toISOString();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function groupByConditionId(positions) {
  const byConditionId = new Map();
  for (const pos of positions) {
    if (!pos?.conditionId) continue;
    const list = byConditionId.get(pos.conditionId) ?? [];
    list.push(pos);
    byConditionId.set(pos.conditionId, list);
  }
  return byConditionId;
}

function inferIndexSetsForCondition(positionsForCondition) {
  // Polymarket’s docs call out the common binary-case partition: 1|2.
  // For non-binary conditions we can’t infer the full partition from /positions.
  const hasOppositeOutcome = positionsForCondition.some((p) => p?.oppositeOutcome);
  if (!hasOppositeOutcome) return null;

  return [1n, 2n];
}

async function monitorRelayerTransaction({
  relayClient,
  transactionID,
  conditionIds,
  recentRedeems,
}) {
  // Treat EXECUTED as an intermediate state; keep polling until MINED/CONFIRMED
  // so we can tell if it actually lands onchain.
  const terminalSuccess = new Set(["STATE_CONFIRMED", "STATE_MINED"]);
  const terminalFailure = new Set(["STATE_FAILED", "STATE_INVALID"]);

  let lastState;

  for (let i = 0; i < config.txStatus.maxPolls; i++) {
    try {
      const txns = await relayClient.getTransaction(transactionID);
      const txn = Array.isArray(txns) && txns.length > 0 ? txns[0] : undefined;
      const state = txn?.state;

      if (state && state !== lastState) {
        lastState = state;
        console.log(
          `[${nowIso()}] relayer status id=${transactionID} conditions=${conditionIds.length} state=${state} tx=${txn?.transactionHash ?? "(unknown)"}`
        );
      }

      if (state && terminalSuccess.has(state)) {
        return;
      }

      if (state && terminalFailure.has(state)) {
        // Allow next tick to try again.
        for (const cid of conditionIds) recentRedeems.delete(cid);
        return;
      }
    } catch (err) {
      console.warn(
        `[${nowIso()}] relayer status poll failed id=${transactionID}:`,
        err?.message ?? err
      );
    }

    await sleep(config.txStatus.pollMs);
  }

  console.log(
    `[${nowIso()}] relayer status timed out id=${transactionID} conditions=${conditionIds.length}`
  );
}

async function tick({ relayClient, recentRedeems, submitState }) {
  const positions = await getRedeemablePositions({
    dataApiUrl: config.dataApiUrl,
    userAddress: config.userAddress,
    sizeThreshold: config.positions.sizeThreshold,
    limit: config.positions.limit,
    sortBy: config.positions.sortBy,
    sortDirection: config.positions.sortDirection,
  });

  const redeemable = positions.filter((p) => p?.redeemable);
  if (redeemable.length === 0) {
    console.log(`[${nowIso()}] no redeemable positions`);
    return;
  }

  const grouped = groupByConditionId(redeemable);
  console.log(
    `[${nowIso()}] found ${redeemable.length} redeemable position(s) across ${grouped.size} condition(s)`
  );

  if (Date.now() < submitState.blockedUntilMs) {
    const remainingSeconds = Math.ceil(
      (submitState.blockedUntilMs - Date.now()) / 1000
    );
    console.log(
      `[${nowIso()}] relayer quota active; retry in ${remainingSeconds}s (at ${new Date(submitState.blockedUntilMs).toISOString()})`
    );
    return;
  }

  const submitCheck = canSubmitNow(submitState);
  if (!submitCheck.ok) {
    console.log(`[${nowIso()}] ${submitCheck.message}`);
    return;
  }

  const batch = [];

  for (const [conditionId, positionsForCondition] of grouped.entries()) {
    const lastRedeemMs = recentRedeems.get(conditionId);
    if (lastRedeemMs && Date.now() - lastRedeemMs < 10 * 60 * 1000) {
      continue;
    }

    const indexSets = inferIndexSetsForCondition(positionsForCondition);
    if (!indexSets) {
      console.warn(
        `[${nowIso()}] skipping ${conditionId}: unable to infer indexSets (non-binary market?)`
      );
      continue;
    }

    const title = positionsForCondition[0]?.title ?? "(unknown market)";
    batch.push({ conditionId, indexSets, title });
  }

  if (batch.length === 0) {
    console.log(`[${nowIso()}] no redeemable conditions ready to submit`);
    return;
  }

  console.log(`[${nowIso()}] batching ${batch.length} redeem(s) into one submit`);

  const txns = batch.map((item) =>
    buildCtfRedeemTxn({
      ctfAddress: config.ctfAddress,
      collateralToken: config.collateralToken,
      conditionId: item.conditionId,
      indexSets: item.indexSets,
    })
  );

  const desiredGas = Math.floor(config.proxyGasLimitPerRedeem * batch.length);
  const proxyGasLimit = Math.min(config.proxyGasLimitCap, desiredGas);

  try {
    // Count the /submit call against our local throttle.
    submitState.submitTimestamps.push(Date.now());

    const submission = await submitTransactions({
      relayClient,
      txns,
      description: `Redeem batch (${batch.length})`,
      proxyGasLimit,
    });

    const now = Date.now();
    for (const item of batch) recentRedeems.set(item.conditionId, now);

    const id = submission?.transactionID;
    console.log(
      `[${nowIso()}] submitted redeem batch count=${batch.length} id=${id ?? "(unknown)"} state=${submission?.state ?? "(unknown)"} tx=${submission?.transactionHash ?? "(unknown)"} gasLimit=${proxyGasLimit}`
    );

    if (id) {
      monitorRelayerTransaction({
        relayClient,
        transactionID: id,
        conditionIds: batch.map((b) => b.conditionId),
        recentRedeems,
      }).catch((err) => {
        console.warn(
          `[${nowIso()}] relayer monitor crashed id=${id}:`,
          err?.message ?? err
        );
      });
    }
  } catch (err) {
    const code = err?.code;
    const retryAfterMs = err?.retryAfterMs;

    if (code === "RELAYER_QUOTA_EXCEEDED") {
      const delay =
        typeof retryAfterMs === "number" && retryAfterMs > 0 ? retryAfterMs : 60_000;
      submitState.blockedUntilMs = Date.now() + delay;

      const remainingSeconds = Math.ceil(
        (submitState.blockedUntilMs - Date.now()) / 1000
      );
      console.error(
        `[${nowIso()}] relayer quota exceeded; retry in ${remainingSeconds}s (at ${new Date(submitState.blockedUntilMs).toISOString()})`
      );
      return;
    }

    console.error(`[${nowIso()}] redeem batch failed:`, err);
    // allow retries next tick
    for (const item of batch) recentRedeems.delete(item.conditionId);
  }
}

function normalizeAddress(address) {
  return String(address).toLowerCase();
}

function deriveExpectedProxyWallet({ signerAddress, proxyFactory }) {
  return getCreate2Address({
    bytecodeHash: PROXY_INIT_CODE_HASH,
    from: proxyFactory,
    salt: keccak256(encodePacked(["address"], [signerAddress])),
  });
}

function deriveExpectedSafe({ signerAddress, safeFactory }) {
  return getCreate2Address({
    bytecodeHash: SAFE_INIT_CODE_HASH,
    from: safeFactory,
    salt: keccak256(
      encodeAbiParameters([{ name: "address", type: "address" }], [signerAddress])
    ),
  });
}

function createLockOrThrow() {
  if (!config.lock.enabled) return () => {};

  try {
    const fd = fs.openSync(config.lock.file, "wx");
    fs.writeFileSync(fd, `${process.pid}\n${nowIso()}\n`);

    const cleanup = () => {
      try {
        fs.unlinkSync(config.lock.file);
      } catch {
        // ignore
      }
    };

    process.on("exit", cleanup);
    process.on("SIGINT", () => process.exit(0));
    process.on("SIGTERM", () => process.exit(0));

    return cleanup;
  } catch (err) {
    throw new Error(
      `Lockfile ${config.lock.file} already exists. Another bot may be running. ` +
        `If not, delete the file or set BOT_LOCK_ENABLED=false.`
    );
  }
}

function canSubmitNow(submitState) {
  const now = Date.now();

  // Drop timestamps older than 60s
  submitState.submitTimestamps = submitState.submitTimestamps.filter(
    (t) => now - t < 60_000
  );

  const oldest = submitState.submitTimestamps[0];
  if (
    submitState.submitTimestamps.length >= config.relayerSubmitThrottle.maxPerMinute &&
    typeof oldest === "number"
  ) {
    const blockedUntilMs = oldest + 60_000;
    const remainingSeconds = Math.max(0, Math.ceil((blockedUntilMs - now) / 1000));
    return {
      ok: false,
      blockedUntilMs,
      message: `local throttle; retry in ${remainingSeconds}s (at ${new Date(blockedUntilMs).toISOString()})`,
    };
  }

  const last = submitState.submitTimestamps[submitState.submitTimestamps.length - 1];
  if (
    typeof last === "number" &&
    config.relayerSubmitThrottle.minIntervalMs > 0 &&
    now - last < config.relayerSubmitThrottle.minIntervalMs
  ) {
    const blockedUntilMs = last + config.relayerSubmitThrottle.minIntervalMs;
    const remainingSeconds = Math.max(0, Math.ceil((blockedUntilMs - now) / 1000));
    return {
      ok: false,
      blockedUntilMs,
      message: `local throttle; retry in ${remainingSeconds}s (at ${new Date(blockedUntilMs).toISOString()})`,
    };
  }

  return { ok: true };
}

async function main() {
  const once = process.argv.includes("--once");

  const signerAddress = privateKeyToAccount(config.privateKey).address;

  createLockOrThrow();

  const relayClient = createRelayerClient({
    privateKey: config.privateKey,
    rpcUrl: config.rpcUrl,
    relayerUrl: config.relayerUrl,
    builder: config.builder,
    relayerTxType: config.relayerTxType,
  });

  console.log(
    `[${nowIso()}] signer=${signerAddress} positionsUser=${config.userAddress} relayerTxType=${config.relayerTxType}`
  );

  if (config.relayerTxType?.toUpperCase() === "PROXY") {
    const proxyFactory = relayClient.contractConfig.ProxyContracts?.ProxyFactory;
    if (proxyFactory) {
      const expectedProxyWallet = deriveExpectedProxyWallet({
        signerAddress,
        proxyFactory,
      });

      console.log(
        `[${nowIso()}] expectedProxyWallet=${expectedProxyWallet} (derived from signer + ProxyFactory)`
      );

      if (normalizeAddress(expectedProxyWallet) !== normalizeAddress(config.userAddress)) {
        throw new Error(
          `RELAYER_TX_TYPE=PROXY mismatch: PRIVATE_KEY controls proxyWallet ${expectedProxyWallet}, but POLY_USER_ADDRESS is ${config.userAddress}. ` +
            `Set POLY_USER_ADDRESS to ${expectedProxyWallet}, or use the PRIVATE_KEY for the owner of ${config.userAddress}.`
        );
      }
    }
  }

  if (config.relayerTxType?.toUpperCase() === "SAFE") {
    const safeFactory = relayClient.contractConfig.SafeContracts?.SafeFactory;
    if (safeFactory) {
      const expectedSafe = deriveExpectedSafe({ signerAddress, safeFactory });
      console.log(
        `[${nowIso()}] expectedSafe=${expectedSafe} (derived from signer + SafeFactory)`
      );

      if (normalizeAddress(expectedSafe) !== normalizeAddress(config.userAddress)) {
        throw new Error(
          `RELAYER_TX_TYPE=SAFE mismatch: the relayer will execute from Safe ${expectedSafe}, but POLY_USER_ADDRESS is ${config.userAddress}. ` +
            `Set POLY_USER_ADDRESS to ${expectedSafe}, OR switch to RELAYER_TX_TYPE=PROXY if your Polymarket positions live on a proxy wallet (common for magic users).`
        );
      }
    }
  }

  await ensureWalletDeployed(relayClient, config.relayerTxType);

  const recentRedeems = new Map();
  const submitState = { blockedUntilMs: 0, submitTimestamps: [] };
  let running = false;

  const runOnce = async () => {
    if (running) return;
    running = true;
    try {
        await tick({ relayClient, recentRedeems, submitState });
    } finally {
      running = false;
    }
  };

  await runOnce();
  if (once) return;

  setInterval(runOnce, config.pollIntervalMs);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
