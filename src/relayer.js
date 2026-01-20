import {
  RelayClient,
  RelayerTxType,
  TransactionType,
} from "@polymarket/builder-relayer-client";
import { BuilderConfig } from "@polymarket/builder-signing-sdk";
import { createWalletClient, encodeFunctionData, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { encodeProxyTransactionData } from "@polymarket/builder-relayer-client/dist/encode/proxy.js";
import { buildProxyTransactionRequest } from "@polymarket/builder-relayer-client/dist/builder/proxy.js";

const ZERO_BYTES32 = `0x${"00".repeat(32)}`;

const ctfAbi = [
  {
    name: "redeemPositions",
    type: "function",
    inputs: [
      { name: "collateralToken", type: "address" },
      { name: "parentCollectionId", type: "bytes32" },
      { name: "conditionId", type: "bytes32" },
      { name: "indexSets", type: "uint256[]" },
    ],
    outputs: [],
  },
];

export function createRelayerClient({
  privateKey,
  rpcUrl,
  relayerUrl,
  builder,
  relayerTxType,
}) {
  const account = privateKeyToAccount(privateKey);
  const wallet = createWalletClient({
    account,
    chain: polygon,
    transport: http(rpcUrl),
  });

  const builderConfig = new BuilderConfig({
    localBuilderCreds: {
      key: builder.key,
      secret: builder.secret,
      passphrase: builder.passphrase,
    },
  });

  const txType =
    relayerTxType?.toUpperCase() === "PROXY"
      ? RelayerTxType.PROXY
      : RelayerTxType.SAFE;

  return new RelayClient(relayerUrl, 137, wallet, builderConfig, txType);
}

export async function ensureWalletDeployed(relayClient, txType) {
  if (txType?.toUpperCase() === "PROXY") return;

  try {
    const response = await relayClient.deploy();
    await response.wait();
  } catch (err) {
    // If already deployed or relayer rejects redundant deploy, continue.
    // The next execute() will still fail if deployment truly missing.
    console.warn("[deploy] skipped/failed:", err?.message ?? err);
  }
}

function parseRelayerQuotaResetMs(payload) {
  const message = payload?.error ?? payload?.message ?? "";
  const match = String(message).match(/resets in (\d+) seconds/i);
  if (!match) return null;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  // Add a small buffer so we don’t immediately hit the edge.
  return seconds * 1000 + 2000;
}

async function submitProxyWithGasLimit(relayClient, txns, metadata, gasLimit) {
  const signer = relayClient.signer;
  if (!signer) throw new Error("Relayer client signer unavailable");

  const from = await signer.getAddress();
  const rp = await relayClient.getRelayPayload(from, TransactionType.PROXY);

  const proxyContractConfig = relayClient.contractConfig.ProxyContracts;
  if (!proxyContractConfig?.ProxyFactory || !proxyContractConfig?.RelayHub) {
    throw new Error("Proxy contract config missing for chain");
  }

  const args = {
    from,
    gasPrice: "0",
    gasLimit: String(gasLimit),
    data: encodeProxyTransactionData(
      txns.map((txn) => ({
        to: txn.to,
        typeCode: 1, // CallType.Call
        data: txn.data,
        value: "0",
      }))
    ),
    relay: rp.address,
    nonce: rp.nonce,
  };

  const request = await buildProxyTransactionRequest(
    signer,
    args,
    proxyContractConfig,
    metadata
  );

  const path = "/submit";
  const body = JSON.stringify(request);

  const builderConfig = relayClient.builderConfig;
  if (!builderConfig) throw new Error("Missing builder config for authenticated submit");

  const builderHeaders = await builderConfig.generateBuilderHeaders("POST", path, body);
  if (!builderHeaders) throw new Error("Failed to generate builder auth headers");

  const res = await fetch(new URL(path, relayClient.relayerUrl), {
    method: "POST",
    headers: {
      ...builderHeaders,
      "content-type": "application/json",
    },
    body,
  });

  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(
      `Relayer submit failed ${res.status} ${res.statusText}: ${JSON.stringify(json)}`
    );

    if (res.status === 429) {
      err.code = "RELAYER_QUOTA_EXCEEDED";
      err.retryAfterMs = parseRelayerQuotaResetMs(json);
    }

    throw err;
  }

  return json;
}

export function buildCtfRedeemTxn({
  ctfAddress,
  collateralToken,
  conditionId,
  indexSets,
}) {
  return {
    to: ctfAddress,
    data: encodeFunctionData({
      abi: ctfAbi,
      functionName: "redeemPositions",
      args: [collateralToken, ZERO_BYTES32, conditionId, indexSets],
    }),
    value: "0",
  };
}

export async function submitTransactions({
  relayClient,
  txns,
  description,
  proxyGasLimit,
}) {
  if (!Array.isArray(txns) || txns.length === 0) {
    throw new Error("No transactions to submit");
  }

  // For PROXY, builder-relayer-client may fall back to a huge default gas limit
  // if RPC estimate fails. Match the website’s behavior by forcing a sane limit.
  if (relayClient.relayTxType === RelayerTxType.PROXY) {
    return submitProxyWithGasLimit(
      relayClient,
      txns,
      description,
      proxyGasLimit ?? 153500
    );
  }

  const response = await relayClient.execute(txns, description);
  // Do not wait for onchain confirmation; caller can poll if desired.
  return response;
}
