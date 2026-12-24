import type { Hex } from "viem";
import { decodeFunctionData, encodeAbiParameters, namehash, parseAbi, toHex } from "viem";
import { packetToBytes } from "viem/ens";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
    clearRegistryCache,
    resolveChainFromRegistry,
} from "../../src/name/resolveChainFromRegistry.js";

const mockReadContract = vi.fn();

vi.mock("viem", async () => {
    const actual = await vi.importActual("viem");
    return {
        ...actual,
        createPublicClient: (): { readContract: typeof mockReadContract } => ({
            readContract: mockReadContract,
        }),
    };
});

const RESOLVER_ADDRESS = "0x1234567890123456789012345678901234567890";

/** Builds the Universal Resolver response for a data record holding `interopAddress`. */
const resolverResponse = (interopAddress: Hex): [Hex, Hex] => [
    encodeAbiParameters([{ type: "bytes" }], [interopAddress]),
    RESOLVER_ADDRESS,
];

describe("resolveChainFromRegistry", () => {
    beforeEach(() => {
        mockReadContract.mockReset();
        clearRegistryCache();
    });

    it("resolves 'optimism' to eip155:10 using cid.eth registry", async () => {
        // ERC-7930 format: 0x0001 (version) + 0x0000 (eip155) + 0x01 (chainRefLen) + 0x0a (10) + 0x00 (addrLen)
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x00010000010a00"));

        const result = await resolveChainFromRegistry("optimism", "cid.eth");

        expect(result).toEqual({ chainType: "eip155", chainReference: "10" });
        expect(mockReadContract).toHaveBeenCalledTimes(1);

        // Verify the lookup goes through the ENS Universal Resolver
        const call = mockReadContract.mock.calls[0][0] as { args: [Hex, Hex] };
        expect(call).toMatchObject({
            address: "0xeeeeeeee14d718c2b47d9923deab1335e144eeee",
            functionName: "resolve",
        });

        // Verify it asks for the interoperable-address data record of the full name
        const [name, data] = call.args;
        expect(name).toBe(toHex(packetToBytes("optimism.cid.eth")));
        const record = decodeFunctionData({
            abi: parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]),
            data,
        });
        expect(record.args).toEqual([namehash("optimism.cid.eth"), "interoperable-address"]);
    });

    it("resolves chain with 2-byte chain reference (arbitrum)", async () => {
        // ERC-7930 format for arbitrum (chain ID 42161 = 0xa4b1)
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x0001000002a4b100"));

        const result = await resolveChainFromRegistry("arbitrum", "cid.eth");

        expect(result).toEqual({ chainType: "eip155", chainReference: "42161" });
    });

    it("resolves using different registry domains", async () => {
        // ERC-7930 format: 0x0001 (version) + 0x0000 (eip155) + 0x01 (chainRefLen) + 0x01 (chain ID 1) + 0x00 (addrLen)
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x00010000010100"));

        const result = await resolveChainFromRegistry("eth", "on.eth");

        expect(result).toEqual({ chainType: "eip155", chainReference: "1" });
    });

    it("returns null when the resolver returns no data", async () => {
        mockReadContract.mockResolvedValueOnce(["0x", RESOLVER_ADDRESS]);

        const result = await resolveChainFromRegistry("unknown", "cid.eth");

        expect(result).toBeNull();
        expect(mockReadContract).toHaveBeenCalledTimes(1);
    });

    it("returns null when the data record is empty", async () => {
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x"));

        const result = await resolveChainFromRegistry("unknown", "cid.eth");

        expect(result).toBeNull();
        expect(mockReadContract).toHaveBeenCalledTimes(1);
    });

    it("returns null for a label with a dot without querying the registry", async () => {
        const result = await resolveChainFromRegistry("base.foo", "on.eth");

        expect(result).toBeNull();
        expect(mockReadContract).not.toHaveBeenCalled();
    });

    it("returns null on RPC error (allows fallback)", async () => {
        mockReadContract.mockRejectedValue(new Error("RPC error"));

        const result = await resolveChainFromRegistry("eth", "cid.eth");

        expect(result).toBeNull();
    });

    it("returns null on contract call revert", async () => {
        mockReadContract.mockRejectedValue(new Error("execution reverted"));

        const result = await resolveChainFromRegistry("eth", "cid.eth");

        expect(result).toBeNull();
    });

    it("returns null for unknown chain type", async () => {
        // Unknown chain type 0x0099
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x00010099010100"));

        const result = await resolveChainFromRegistry("unknown", "cid.eth");

        expect(result).toBeNull();
    });

    it("caches resolution results and skips RPC on repeated calls", async () => {
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x00010000010a00"));

        const result1 = await resolveChainFromRegistry("optimism", "cid.eth");
        expect(result1).toEqual({ chainType: "eip155", chainReference: "10" });
        expect(mockReadContract).toHaveBeenCalledTimes(1);

        // Second call: should return cached result with no additional RPC calls
        const result2 = await resolveChainFromRegistry("optimism", "cid.eth");
        expect(result2).toEqual({ chainType: "eip155", chainReference: "10" });
        expect(mockReadContract).toHaveBeenCalledTimes(1); // still 1, no new calls
    });

    it("caches null results for failed lookups", async () => {
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x"));

        const result1 = await resolveChainFromRegistry("unknown", "cid.eth");
        expect(result1).toBeNull();
        expect(mockReadContract).toHaveBeenCalledTimes(1);

        // Second call: should return cached null with no additional RPC calls
        const result2 = await resolveChainFromRegistry("unknown", "cid.eth");
        expect(result2).toBeNull();
        expect(mockReadContract).toHaveBeenCalledTimes(1);
    });

    it("deduplicates concurrent requests for the same label+domain", async () => {
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x00010000010a00"));

        // Fire two requests concurrently — they should share a single in-flight promise
        const [result1, result2] = await Promise.all([
            resolveChainFromRegistry("optimism", "cid.eth"),
            resolveChainFromRegistry("optimism", "cid.eth"),
        ]);

        expect(result1).toEqual({ chainType: "eip155", chainReference: "10" });
        expect(result2).toEqual({ chainType: "eip155", chainReference: "10" });
        expect(mockReadContract).toHaveBeenCalledTimes(1);
    });

    it("retries after a transient RPC error (does not cache errors)", async () => {
        // First call: fails
        mockReadContract.mockRejectedValueOnce(new Error("RPC error"));

        const result1 = await resolveChainFromRegistry("optimism", "cid.eth");
        expect(result1).toBeNull();

        // Second call: succeeds — error was not cached
        mockReadContract.mockResolvedValueOnce(resolverResponse("0x00010000010a00"));

        const result2 = await resolveChainFromRegistry("optimism", "cid.eth");
        expect(result2).toEqual({ chainType: "eip155", chainReference: "10" });
    });
});
