export interface FreighterApiError {
  code?: number;
  message: string;
  ext?: string[];
}

export interface FreighterAddressResult {
  address?: string;
  error?: FreighterApiError | string | unknown;
}

export interface FreighterNetworkResult {
  network?: string;
  networkUrl?: string;
  networkPassphrase?: string;
  sorobanRpcUrl?: string;
  error?: FreighterApiError | string | unknown;
}

export interface FreighterSignTransactionOptions {
  network?: string;
  networkPassphrase?: string;
  address?: string;
}

export interface FreighterSignTransactionResult {
  signedTxXdr?: string;
  signerAddress?: string;
  error?: FreighterApiError | string | unknown;
}

export interface FreighterAPI {
  isConnected: () => Promise<{ isConnected: boolean; error?: unknown }>;
  isAllowed?: () => Promise<{ isAllowed: boolean; error?: unknown }>;
  setAllowed?: () => Promise<{ isAllowed: boolean; error?: unknown }>;
  requestAccess: () => Promise<FreighterAddressResult>;
  getAddress: () => Promise<FreighterAddressResult>;
  signTransaction: (
    transactionXdr: string,
    opts?: FreighterSignTransactionOptions,
  ) => Promise<string | FreighterSignTransactionResult>;
  signMessage?: (
    message: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<{
    signedMessage: string | Uint8Array | null;
    signerAddress: string;
    error?: unknown;
  }>;
  signAuthEntry?: (
    entryXdr: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<{
    signedAuthEntry: string | null;
    signerAddress: string;
    error?: unknown;
  }>;
  addToken?: (args: {
    contractId: string;
    networkPassphrase?: string;
  }) => Promise<{ contractId: string; error?: unknown }>;
  getNetworkDetails?: () => Promise<FreighterNetworkResult>;
  getNetwork?: () => Promise<FreighterNetworkResult>;
  watchAddress?: (callback: (address: string) => void) => () => void;
  watchNetwork?: (callback: (network: string) => void) => () => void;
}

export type WalletAdapter = FreighterAPI;
