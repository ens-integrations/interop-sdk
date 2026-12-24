import {
    createPublicClient,
    decodeFunctionResult,
    encodeFunctionData,
    http,
    namehash,
    parseAbi,
    toHex,
} from "viem";
import * as chains from "viem/chains";
import { packetToBytes } from "viem/ens";

import { decodeAddress } from "../address/index.js";
import { ChainTypeName } from "../constants/interopAddress.js";
import { getRpcUrl } from "./getRpcUrl.js";

/** Default onchain ENS registry domain for chain resolution. */
export const DEFAULT_REGISTRY_DOMAIN = "on.eth";

// Universal Resolver ABI - canonical entry point for ENS resolution (ENSv1 and ENSv2)
const UNIVERSAL_RESOLVER_ABI = parseAbi([
    "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
]);

// ENSIP-24 data record holding the ERC-7930 address of a chain
const DATA_RESOLVER_ABI = parseAbi([
    "function data(bytes32 node, string key) view returns (bytes)",
]);
const INTEROPERABLE_ADDRESS_KEY = "interoperable-address";

export interface ResolvedChainFromRegistry {
    chainType: ChainTypeName;
    chainReference: string;
}

// Cache resolution promises per label+domain pair — deduplicates concurrent requests
const resolutionCache = new Map<string, Promise<ResolvedChainFromRegistry | null>>();

/** Clears the resolution cache. Useful for testing. */
export function clearRegistryCache(): void {
    resolutionCache.clear();
}

async function resolveLabel(
    label: string,
    registryDomain: string,
    rpcUrl?: string,
): Promise<ResolvedChainFromRegistry | null> {
    // A label is a single name segment: the registry would resolve "base.foo" as "base"
    if (label.includes(".")) {
        return null;
    }

    const client = createPublicClient({
        chain: chains.mainnet,
        transport: http(getRpcUrl(rpcUrl)),
    });

    const name = `${label}.${registryDomain}`;
    const [result] = await client.readContract({
        address: chains.mainnet.contracts.ensUniversalResolver.address,
        abi: UNIVERSAL_RESOLVER_ABI,
        functionName: "resolve",
        args: [
            toHex(packetToBytes(name)),
            encodeFunctionData({
                abi: DATA_RESOLVER_ABI,
                functionName: "data",
                args: [namehash(name), INTEROPERABLE_ADDRESS_KEY],
            }),
        ],
    });
    if (result === "0x") {
        return null;
    }

    const interopAddrBytes = decodeFunctionResult({
        abi: DATA_RESOLVER_ABI,
        functionName: "data",
        data: result,
    });

    if (interopAddrBytes === "0x") {
        return null;
    }

    const decoded = decodeAddress(interopAddrBytes, { representation: "text" });
    if (decoded.chainReference == null) {
        return null;
    }
    return {
        chainType: decoded.chainType as ChainTypeName,
        chainReference: decoded.chainReference,
    };
}

/**
 * Resolves a chain label to chainType and chainReference using an onchain ENS-based registry.
 *
 * This implements forward resolution via the ENS Universal Resolver:
 * 1. Resolves the "interoperable-address" data record (ENSIP-24) of `<label>.<registryDomain>`
 * 2. Decodes the returned ERC-7930 binary format
 *
 * Results are cached in memory. Concurrent calls for the same label+domain share a single
 * in-flight request. Transient errors are not cached and will be retried on the next call.
 *
 * @param label - The chain label to resolve (e.g., "optimism", "arbitrum", "base")
 * @param registryDomain - The ENS registry domain (e.g., "on.eth")
 * @param rpcUrl - Optional custom mainnet RPC URL. Falls back to MAINNET_RPC_URL env var, then a default public endpoint.
 * @returns The resolved chainType and chainReference, or null if resolution fails
 *
 * @example
 * ```ts
 * // Resolve "optimism" using on.eth registry
 * const result = await resolveChainFromRegistry("optimism", "on.eth");
 * // result: { chainType: "eip155", chainReference: "10" }
 * ```
 */
export function resolveChainFromRegistry(
    label: string,
    registryDomain: string,
    rpcUrl?: string,
): Promise<ResolvedChainFromRegistry | null> {
    const cacheKey = `${label}:${registryDomain}`;
    const existing = resolutionCache.get(cacheKey);
    if (existing) return existing;

    const promise = resolveLabel(label, registryDomain, rpcUrl).catch(() => {
        // Evict on error so the next call retries
        resolutionCache.delete(cacheKey);
        return null;
    });
    resolutionCache.set(cacheKey, promise);
    return promise;
}
