"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TokenBalance, WalletNetwork, WalletStatus } from "../../stores/useWalletStore";
import { useWalletStore } from "../../stores/useWalletStore";
import { useWalletToasts } from "../../hooks/useWalletToasts";
import { trackAction } from "../../lib/observability";
import { isValidStellarAddress } from "../../utils/stellar";

import type { WalletAdapter } from "../../../types/wallet";

type FreighterApi = typeof import("@stellar/freighter-api");

interface ExtendedFreighterApi {
  isConnected: () => Promise<{ isConnected: boolean; error?: string }>;
  requestAccess: () => Promise<FreighterAddressResult>;
  getAddress: () => Promise<FreighterAddressResult>;
  signTransaction: (
    xdr: string,
    opts?: { network?: string; networkPassphrase?: string },
  ) => Promise<string | { signedTxXdr?: string; error?: string }>;
  getNetworkDetails?: () => Promise<FreighterNetworkResult>;
  getNetwork?: () => Promise<FreighterNetworkResult>;
  watchAddress?: (callback: (address: string) => void) => () => void;
  watchNetwork?: (callback: (network: string) => void) => () => void;
}

interface WalletProviderContextValue {
  connectWallet: () => Promise<void>;
  disconnectWallet: () => void;
  refreshWallet: () => Promise<void>;
  isFreighterAvailable: boolean;
  signTransaction: (unsignedTxXdr: string) => Promise<string>;
}

interface WalletProviderProps {
  children: ReactNode;
  /**
   * Optional wallet adapter for testing. When supplied, the provider uses
   * this adapter instead of dynamically importing @stellar/freighter-api.
   * This is the injection seam that allows WalletTestDouble to be used in
   * unit/integration/E2E tests without monkey-patching globals.
   *
   * @example
   * ```tsx
   * const wallet = new WalletTestDouble({ account: "borrower" });
   * render(<WalletProvider walletAdapter={wallet}><App /></WalletProvider>);
   * ```
   */
  walletAdapter?: WalletAdapter;
}

interface FreighterAddressResult {
  address?: string;
  error?: unknown;
}

interface FreighterNetworkResult {
  network?: string;
  networkUrl?: string;
  error?: unknown;
}

interface HorizonBalance {
  balance: string;
  asset_type: "native" | "credit_alphanum4" | "credit_alphanum12" | "liquidity_pool_shares";
  asset_code?: string;
}

const WalletProviderContext = createContext<WalletProviderContextValue | null>(null);

const NETWORK_CHAIN_IDS: Record<string, number> = {
  PUBLIC: 1,
  TESTNET: 2,
  FUTURENET: 3,
  STANDALONE: 4,
};

function normalizeWalletError(error: unknown): string {
  if (typeof error === "string" && error.length > 0) {
    return error;
  }

  if (error && typeof error === "object") {
    if ("message" in error && typeof error.message === "string") {
      return error.message;
    }

    if ("error" in error) {
      return normalizeWalletError(error.error);
    }
  }

  return "Unable to complete the wallet action.";
}

function mapWalletNetwork(networkName: string | undefined): WalletNetwork {
  const normalized = (networkName ?? "UNKNOWN").toUpperCase();

  return {
    chainId: NETWORK_CHAIN_IDS[normalized] ?? 0,
    name: normalized,
    isSupported: normalized in NETWORK_CHAIN_IDS,
  };
}

function getFallbackHorizonUrl(networkName: string | undefined): string {
  const normalized = (networkName ?? "").toUpperCase();

  if (normalized === "PUBLIC") {
    return "https://horizon.stellar.org";
  }

  return "https://horizon-testnet.stellar.org";
}

function mapBalances(balances: HorizonBalance[] | undefined): TokenBalance[] {
  return (balances ?? []).map((balance) => ({
    symbol: balance.asset_type === "native" ? "XLM" : (balance.asset_code ?? "ASSET"),
    amount: balance.balance,
    usdValue: null,
  }));
}

async function loadFreighterApi(): Promise<FreighterApi> {
  return import("@stellar/freighter-api");
}

export function WalletProvider({ children, walletAdapter }: WalletProviderProps) {
  const queryClient = useQueryClient();
  const address = useWalletStore((state) => state.address);
  const shouldAutoReconnect = useWalletStore((state) => state.shouldAutoReconnect);
  const setConnected = useWalletStore((state) => state.setConnected);
  const disconnect = useWalletStore((state) => state.disconnect);
  const disconnectAndCleanup = useWalletStore((state) => state.disconnectAndCleanup);
  const setQueryClient = useWalletStore((state) => state.setQueryClient);
  const setBalances = useWalletStore((state) => state.setBalances);
  const setNetwork = useWalletStore((state) => state.setNetwork);
  const setStatus = useWalletStore((state) => state.setStatus);
  const setError = useWalletStore((state) => state.setError);
  const setLoadingBalances = useWalletStore((state) => state.setLoadingBalances);
  const [isFreighterAvailable, setIsFreighterAvailable] = useState(false);
  const syncRef = useRef<Promise<void> | null>(null);

  /**
   * Returns the wallet adapter to use. When a test double is injected via
   * the `walletAdapter` prop it is used directly; otherwise the real
   * @stellar/freighter-api is loaded lazily.
   */
  async function getAdapter(): Promise<ExtendedFreighterApi> {
    if (walletAdapter) {
      return walletAdapter as unknown as ExtendedFreighterApi;
    }
    return (await loadFreighterApi()) as unknown as ExtendedFreighterApi;
  }

  // Set query client for disconnect cleanup
  useEffect(() => {
    setQueryClient(queryClient);
  }, [queryClient, setQueryClient]);

  async function refreshBalances(nextAddress: string, horizonUrl: string, status: WalletStatus) {
    setLoadingBalances(true);

    try {
      const response = await fetch(`${horizonUrl}/accounts/${nextAddress}`);

      if (response.status === 404) {
        setBalances([]);
        return;
      }

      if (!response.ok) {
        throw new Error(`Failed to fetch balances from Horizon (${response.status})`);
      }

      const data = (await response.json()) as { balances?: HorizonBalance[] };
      setBalances(mapBalances(data.balances));
      setError(null, status);
    } catch (error) {
      setBalances([]);
      setError(normalizeWalletError(error), status);
    }
  }

  async function syncWallet(interactive: boolean) {
    if (syncRef.current) {
      return syncRef.current;
    }

    const task = (async () => {
      const api = await getAdapter();
      const installationState = await api.isConnected();

      if (installationState.error || !installationState.isConnected) {
        setIsFreighterAvailable(false);
        throw new Error("Freighter is not installed or unavailable in this browser.");
      }

      setIsFreighterAvailable(true);

      const addressResult = (
        interactive ? await api.requestAccess() : await api.getAddress()
      ) as FreighterAddressResult;

      if (addressResult.error) {
        throw new Error(normalizeWalletError(addressResult.error));
      }

      if (!addressResult.address) {
        if (!interactive) {
          disconnect();
          return;
        }

        throw new Error("No Stellar address was returned by Freighter.");
      }

      const networkResult: FreighterNetworkResult = api.getNetworkDetails
        ? await api.getNetworkDetails()
        : api.getNetwork
          ? await api.getNetwork()
          : { error: "Network info not available." };

      if (networkResult.error) {
        throw new Error(normalizeWalletError(networkResult.error));
      }

      const walletNetwork = mapWalletNetwork(networkResult.network);
      const nextStatus: WalletStatus = walletNetwork.isSupported ? "connected" : "error";

      setConnected(addressResult.address, walletNetwork);
      setNetwork(walletNetwork);
      setStatus(nextStatus);

      if (!walletNetwork.isSupported) {
        setError(
          `Unsupported wallet network: ${walletNetwork.name}. Switch to PUBLIC, TESTNET, FUTURENET, or STANDALONE.`,
          "error",
        );
      } else {
        setError(null, "connected");
      }

      await refreshBalances(
        addressResult.address,
        networkResult.networkUrl || getFallbackHorizonUrl(networkResult.network),
        nextStatus,
      );
    })()
      .catch((error) => {
        if (interactive) {
          disconnect();
          setError(normalizeWalletError(error), "error");
          throw error;
        }
      })
      .finally(() => {
        syncRef.current = null;
      });

    syncRef.current = task;
    return task;
  }

  async function connectWallet() {
    setStatus("connecting");
    setError(null, "connecting");
    await syncWallet(true);
  }

  function disconnectWallet() {
    disconnectAndCleanup();
  }

  const NETWORK_PASSPHRASES: Record<string, string> = {
    PUBLIC: "Public Global Stellar Network ; October 2015",
    TESTNET: "Test SDF Network ; September 2015",
    FUTURENET: "Test SDF Future Network ; October 2022",
    STANDALONE: "Standalone Network ; Separate from SDF",
  };

  async function signTransaction(unsignedTxXdr: string): Promise<string> {
    const api = await getAdapter();
    const networkName = useWalletStore.getState().network?.name ?? "TESTNET";
    const networkPassphrase = NETWORK_PASSPHRASES[networkName] ?? NETWORK_PASSPHRASES.TESTNET;

    const result = await api.signTransaction(unsignedTxXdr, {
      networkPassphrase,
    });

    if (typeof result === "string") {
      return result;
    }

    if (result.error) {
      throw new Error(normalizeWalletError(result.error));
    }

    if (result.signedTxXdr) {
      return result.signedTxXdr;
    }

    throw new Error("Signing failed: No signed transaction returned.");
  }

  async function refreshWallet() {
    if (!shouldAutoReconnect && !address) return;
    await syncWallet(false);
  }

  // Toast notifications for wallet state changes
  useWalletToasts();

  // Initial check and Auto-reconnect
  useEffect(() => {
    let cancelled = false;

    void getAdapter()
      .then((api) => api.isConnected())
      .then(async (result) => {
        if (!cancelled) {
          const isAvailable = Boolean(result.isConnected && !result.error);
          setIsFreighterAvailable(isAvailable);

          if (isAvailable && shouldAutoReconnect) {
            await refreshWallet();
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setIsFreighterAvailable(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [shouldAutoReconnect]);

  // Event Listeners
  useEffect(() => {
    let unwatchAddress: (() => void) | undefined;
    let unwatchNetwork: (() => void) | undefined;

    void getAdapter().then((apiRaw) => {
      const api = apiRaw as unknown as ExtendedFreighterApi;

      if (typeof api.watchAddress === "function") {
        unwatchAddress = api.watchAddress((newAddress: string) => {
          if (!newAddress && address) {
            // Wallet disconnected entirely
            disconnectAndCleanup();
          } else if (newAddress && newAddress !== address) {
            // Account switched - validate the new address
            if (!isValidStellarAddress(newAddress)) {
              trackAction("wallet_account_switch_invalid_address", { 
                newAddress: newAddress.slice(0, 8) + "..." 
              });
              // Don't proceed with invalid address
              return;
            }
            
            // Track account switch for observability
            trackAction("wallet_account_switch_detected", {
              oldAddress: address ? address.slice(0, 8) + "..." : "none",
              newAddress: newAddress.slice(0, 8) + "...",
            });
            
            // Reconcile state: invalidate old account queries, update user store
            const { reconcileAccountSwitch } = useWalletStore.getState();
            reconcileAccountSwitch(address, newAddress);
            
            // Refresh wallet state with new address
            void refreshWallet();
          }
        });
      }

      if (typeof api.watchNetwork === "function") {
        unwatchNetwork = api.watchNetwork((newNetwork: string) => {
          void refreshWallet();
        });
      }
    });

    return () => {
      if (unwatchAddress) unwatchAddress();
      if (unwatchNetwork) unwatchNetwork();
    };
  }, [address]);

  return (
    <WalletProviderContext.Provider
      value={{
        connectWallet,
        disconnectWallet,
        refreshWallet,
        isFreighterAvailable,
        signTransaction,
      }}
    >
      {children}
    </WalletProviderContext.Provider>
  );
}

export function useWallet() {
  const context = useContext(WalletProviderContext);

  if (!context) {
    throw new Error("useWallet must be used inside WalletProvider.");
  }

  return context;
}
