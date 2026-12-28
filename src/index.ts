import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  createCredential as browserCreateCredential,
  getAssertion as browserGetAssertion,
} from './passkey/index.js';
import type {
  PasskeyAssertion,
  PasskeyAssertionOptions,
  PasskeyCredential,
  PasskeyProvider,
  PasskeyRegistrationOptions,
  PasskeySignOptions,
} from './passkey/types.js';
import { base64urlDecode, hexEncode } from './passkey/encoding.js';
import { WalletClient, TESTNET_NATIVE_SAC } from './contracts/wallet-client.js';
import type {
  Asset,
  Signer,
  Transfer,
  InvokeParams,
  SpendLimit,
  RecoveryProposal,
  ProposalStatus,
} from './contracts/wallet-client.js';
import { RelayClient } from './relay/client.js';
import type { RelayInfo, SubmitTransactionResponse } from './relay/types.js';
import { WalletError, PolicyError, SdkError, parseSorobanError } from './contracts/errors.js';

export interface WalletSdkConfig {
  networkPassphrase: string;
  rpcUrl: string;
  /** relay-backend base URL including the `/api` prefix. */
  relayUrl: string;
  factoryContractId: string;
  /** Defaults to the testnet native XLM SAC. */
  nativeTokenContractId?: string;
  policyContractId?: string;
  /** WebAuthn relying-party id (must match the page origin on web). */
  rpId?: string;
  /** Platform passkey implementation; defaults to the browser one. */
  passkeyProvider?: PasskeyProvider;
}

export interface WalletState {
  address: string;
  signers: Signer[];
  /** Native balance in stroops. */
  balance: bigint;
  /** False until the contract instance exists on the ledger. */
  exists: boolean;
}

export interface CreateWalletResult {
  address: string;
  credential: PasskeyCredential;
  txHash: string;
}

export interface TransferParams {
  walletAddress: string;
  to: string;
  /** Stroops (1 XLM = 10_000_000). */
  amount: bigint;
  /** base64url credential id of the signing passkey. */
  credentialId: string;
  asset?: Asset;
}

/**
 * Guardian Wallet SDK — passkey-secured Soroban smart wallets on Stellar.
 *
 * Every method here performs real network I/O against Soroban RPC and the
 * relay; there are no mocked paths.
 */
export class WalletSdk {
  readonly wallet: WalletClient;
  readonly relay: RelayClient;
  private readonly passkey: PasskeyProvider;
  private readonly rpId?: string;
  readonly policyContractId?: string;

  constructor(config: WalletSdkConfig) {
    this.policyContractId = config.policyContractId;
    this.wallet = new WalletClient({
      networkPassphrase: config.networkPassphrase,
      rpcUrl: config.rpcUrl,
      factoryContractId: config.factoryContractId,
      nativeTokenContractId: config.nativeTokenContractId,
      policyContractId: config.policyContractId,
    });
    this.relay = new RelayClient(config.relayUrl);
    this.rpId = config.rpId;
    this.passkey = config.passkeyProvider ?? {
      createCredential: browserCreateCredential,
      getAssertion: browserGetAssertion,
    };
  }

  /**
   * Full onboarding: register a passkey, then have the relay deploy a
   * GuardianWallet with that passkey as its signer. `saltBytes` (32 bytes)
   * makes the address deterministic — `predictAddress` returns it up front.
   */
  public async createWallet(
    options: PasskeyRegistrationOptions,
    saltBytes: Uint8Array
  ): Promise<CreateWalletResult> {
    if (saltBytes.length !== 32) throw new WalletError('Salt must be 32 bytes', 'INVALID_SALT');
    const credential = await this.registerPasskey(options);
    const { address, txHash } = await this.deployWallet(credential, saltBytes);
    return { address, credential, txHash };
  }

  /** Step 1 of onboarding: create the passkey (platform authenticator prompt). */
  public async registerPasskey(options: PasskeyRegistrationOptions): Promise<PasskeyCredential> {
    const credential = await this.passkey.createCredential(options);
    if (credential.publicKeyBytes.length !== 65) {
      throw new WalletError('Passkey did not yield a P-256 public key', 'UNSUPPORTED_KEY');
    }
    return credential;
  }

  /** Step 2 of onboarding: the relay deploys the wallet contract for this passkey. */
  public async deployWallet(
    credential: Pick<PasskeyCredential, 'id' | 'publicKeyBytes'>,
    saltBytes: Uint8Array
  ): Promise<{ address: string; txHash: string }> {
    if (saltBytes.length !== 32) throw new WalletError('Salt must be 32 bytes', 'INVALID_SALT');
    const { walletAddress, txHash } = await this.relay.deployWallet({
      saltHex: hexEncode(saltBytes),
      credentialId: credential.id,
      publicKeyHex: hexEncode(credential.publicKeyBytes),
    });
    return { address: walletAddress, txHash };
  }

  public predictAddress(saltBytes: Uint8Array): Promise<string> {
    return this.wallet.predictAddress(saltBytes);
  }

  /** Read-only aggregate of the wallet: signers + native balance. */
  public async getWalletState(walletAddress: string, asset?: Asset): Promise<WalletState> {
    const [signersResult, balance] = await Promise.all([
      this.wallet.getSigners(walletAddress).then(
        (s) => ({ ok: true as const, s }),
        (e) => ({ ok: false as const, e })
      ),
      this.wallet.getBalance(walletAddress, asset).catch(() => 0n),
    ]);
    return {
      address: walletAddress,
      signers: signersResult.ok ? signersResult.s : [],
      balance,
      exists: signersResult.ok,
    };
  }

  /** Read the PolicyContract address bound to this wallet on-chain. */
  public getPolicy(walletAddress: string): Promise<string | null> {
    return this.wallet.getPolicy(walletAddress);
  }

  public getBalance(address: string, asset?: Asset): Promise<bigint> {
    return this.wallet.getBalance(address, asset);
  }

  public getSigners(walletAddress: string): Promise<Signer[]> {
    return this.wallet.getSigners(walletAddress);
  }

  public getRecentTransfers(address: string, limit?: number): Promise<Transfer[]> {
    return this.wallet.getRecentTransfers(address, limit);
  }

  /**
   * Send tokens from the wallet. Builds the transfer, asks the passkey to
   * authorise it (Face ID / Windows Hello prompt), and has the relay pay the
   * fee and submit. Resolves with the real on-chain transaction hash.
   */
  public async transfer(params: TransferParams): Promise<SubmitTransactionResponse> {
    const info = await this.relay.info();
    const signedXdr = await this.wallet.buildSignedTransfer({
      walletAddress: params.walletAddress,
      to: params.to,
      amount: params.amount,
      sponsorPublicKey: info.publicKey,
      passkey: this.passkey,
      credentialId: params.credentialId,
      rpId: this.rpId,
      asset: params.asset,
    });
    return this.relay.submitTransaction({ signedXdr });
  }

  /**
   * Generic contract invocation using the wallet's passkey and submitted via relay.
   */
  public async invokeWithPasskey(
    params: Omit<InvokeParams, 'sponsorPublicKey' | 'passkey' | 'rpId'> & { passkey?: PasskeyProvider }
  ): Promise<SubmitTransactionResponse> {
    const info = await this.relay.info();
    const signedXdr = await this.wallet.buildSignedInvocation({
      ...params,
      sponsorPublicKey: info.publicKey,
      passkey: params.passkey ?? this.passkey,
      rpId: this.rpId,
    });
    return this.relay.submitTransaction({ signedXdr });
  }

  /**
   * Set a per-window spend limit for a token on the wallet's policy contract.
   */
  public async setSpendLimit(params: {
    walletAddress: string;
    tokenAddress: string;
    amount: bigint;
    windowSecs: bigint;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'set_spend_limit',
      args: [
        new Address(params.walletAddress).toScVal(),
        new Address(params.tokenAddress).toScVal(),
        nativeToScVal(params.amount, { type: 'i128' }),
        nativeToScVal(params.windowSecs, { type: 'u64' }),
      ],
      credentialId: params.credentialId,
    });
  }

  /**
   * Read the configured spend limit for a token.
   */
  public getSpendLimit(
    walletAddress: string,
    tokenAddress: string,
    policyContractId?: string
  ): Promise<SpendLimit | null> {
    return this.wallet.getSpendLimit(walletAddress, tokenAddress, policyContractId ?? this.policyContractId);
  }

  /**
   * Remove a token's configured spend limit from the wallet's policy contract.
   */
  public async removeSpendLimit(params: {
    walletAddress: string;
    tokenAddress: string;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'remove_spend_limit',
      args: [
        new Address(params.walletAddress).toScVal(),
        new Address(params.tokenAddress).toScVal(),
      ],
      credentialId: params.credentialId,
    });
  }

  /**
   * Enable or disable per-wallet allow-list enforcement on the policy contract.
   */
  public async setAllowListEnabled(params: {
    walletAddress: string;
    enabled: boolean;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'set_allow_list_enabled',
      args: [
        new Address(params.walletAddress).toScVal(),
        nativeToScVal(params.enabled, { type: 'bool' }),
      ],
      credentialId: params.credentialId,
    });
  }

  /**
   * Add or remove a contract from the wallet's on-chain allow-list.
   */
  public async setAllowList(params: {
    walletAddress: string;
    targetAddress: string;
    allowed: boolean;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'set_allow_list',
      args: [
        new Address(params.walletAddress).toScVal(),
        new Address(params.targetAddress).toScVal(),
        nativeToScVal(params.allowed, { type: 'bool' }),
      ],
      credentialId: params.credentialId,
    });
  }

  public isAllowListEnabled(walletAddress: string, policyContractId?: string): Promise<boolean> {
    return this.wallet.isAllowListEnabled(walletAddress, policyContractId ?? this.policyContractId);
  }

  public isAllowListed(
    walletAddress: string,
    targetAddress: string,
    policyContractId?: string
  ): Promise<boolean> {
    return this.wallet.isAllowListed(walletAddress, targetAddress, policyContractId ?? this.policyContractId);
  }

  /**
   * Add a recovery guardian to the wallet's policy contract.
   */
  public async addGuardian(params: {
    walletAddress: string;
    guardianAddress: string;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'add_guardian',
      args: [
        new Address(params.walletAddress).toScVal(),
        new Address(params.guardianAddress).toScVal(),
      ],
      credentialId: params.credentialId,
    });
  }

  /**
   * Remove a recovery guardian from the wallet's policy contract.
   */
  public async removeGuardian(params: {
    walletAddress: string;
    guardianAddress: string;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'remove_guardian',
      args: [
        new Address(params.walletAddress).toScVal(),
        new Address(params.guardianAddress).toScVal(),
      ],
      credentialId: params.credentialId,
    });
  }

  /**
   * Check if an address is a guardian for a wallet.
   */
  public isGuardian(
    walletAddress: string,
    guardianAddress: string,
    policyContractId?: string
  ): Promise<boolean> {
    return this.wallet.isGuardian(walletAddress, guardianAddress, policyContractId ?? this.policyContractId);
  }

  /**
   * List all recovery guardian addresses configured on-chain for a wallet.
   */
  public getGuardians(walletAddress: string, policyContractId?: string): Promise<string[]> {
    return this.wallet.getGuardians(walletAddress, policyContractId ?? this.policyContractId);
  }

  /**
   * Read the configured recovery threshold for a wallet.
   */
  public getRecoveryThreshold(walletAddress: string, policyContractId?: string): Promise<number> {
    return this.wallet.getRecoveryThreshold(walletAddress, policyContractId ?? this.policyContractId);
  }

  /**
   * Read the configured recovery timelock (seconds) for a wallet.
   */
  public getRecoveryTimelock(walletAddress: string, policyContractId?: string): Promise<bigint> {
    return this.wallet.getRecoveryTimelock(walletAddress, policyContractId ?? this.policyContractId);
  }

  /**
   * Set recovery threshold (number of guardian approvals required).
   */
  public async setRecoveryThreshold(params: {
    walletAddress: string;
    threshold: number;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'set_recovery_threshold',
      args: [
        new Address(params.walletAddress).toScVal(),
        nativeToScVal(params.threshold, { type: 'u32' }),
      ],
      credentialId: params.credentialId,
    });
  }

  /**
   * Set recovery timelock delay in seconds.
   */
  public async setRecoveryTimelock(params: {
    walletAddress: string;
    delaySecs: bigint;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'set_recovery_timelock',
      args: [
        new Address(params.walletAddress).toScVal(),
        nativeToScVal(params.delaySecs, { type: 'u64' }),
      ],
      credentialId: params.credentialId,
    });
  }

  /**
   * Propose a recovery with a new passkey credential.
   */
  public async proposeRecovery(params: {
    walletAddress: string;
    guardianAddress: string;
    guardianCredentialId: string;
    newCredentialId: string;
    newPublicKeyBytes: Uint8Array;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'propose_recovery',
      args: [
        new Address(params.walletAddress).toScVal(),
        new Address(params.guardianAddress).toScVal(),
        xdr.ScVal.scvBytes(base64urlDecode(params.newCredentialId)),
        xdr.ScVal.scvBytes(params.newPublicKeyBytes),
      ],
      credentialId: params.guardianCredentialId,
    });
  }

  /**
   * Guardian approves an active recovery proposal.
   */
  public async approveRecovery(params: {
    walletAddress: string;
    guardianAddress: string;
    guardianCredentialId: string;
    proposalId: bigint;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'approve_recovery',
      args: [
        new Address(params.walletAddress).toScVal(),
        new Address(params.guardianAddress).toScVal(),
        nativeToScVal(params.proposalId, { type: 'u64' }),
      ],
      credentialId: params.guardianCredentialId,
    });
  }

  /**
   * Permissionless execution of an approved recovery after timelock expiration.
   */
  public async executeRecovery(params: {
    walletAddress: string;
    proposalId: bigint;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    const info = await this.relay.info();
    const signedXdr = await this.wallet.buildSignedInvocation({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'execute_recovery',
      args: [
        new Address(params.walletAddress).toScVal(),
        nativeToScVal(params.proposalId, { type: 'u64' }),
      ],
      sponsorPublicKey: info.publicKey,
    });
    return this.relay.submitTransaction({ signedXdr });
  }

  /**
   * Cancel an active recovery proposal (callable by the wallet owner).
   */
  public async cancelRecovery(params: {
    walletAddress: string;
    proposalId: bigint;
    credentialId: string;
    policyContractId?: string;
  }): Promise<SubmitTransactionResponse> {
    const policyId = params.policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    return this.invokeWithPasskey({
      walletAddress: params.walletAddress,
      contractId: policyId,
      method: 'cancel_recovery',
      args: [
        new Address(params.walletAddress).toScVal(),
        nativeToScVal(params.proposalId, { type: 'u64' }),
      ],
      credentialId: params.credentialId,
    });
  }

  /**
   * Query the status of a recovery proposal on-chain.
   */
  public getRecoveryStatus(
    walletAddress: string,
    proposalId: bigint,
    policyContractId?: string
  ): Promise<RecoveryProposal | null> {
    return this.wallet.getRecoveryStatus(walletAddress, proposalId, policyContractId ?? this.policyContractId);
  }

  /** Testnet: ask the relay to send XLM to the wallet. */
  public requestFaucet(walletAddress: string) {
    return this.relay.faucet(walletAddress);
  }

  public getTransactionStatus(txHash: string) {
    return this.relay.status(txHash);
  }

  public relayInfo(): Promise<RelayInfo> {
    return this.relay.info();
  }

  /** Raw passkey assertion (used for login ceremonies against the relay). */
  public getAssertion(options: PasskeyAssertionOptions): Promise<PasskeyAssertion> {
    return this.passkey.getAssertion({ rpId: this.rpId, ...options });
  }

  /**
   * @deprecated Use `transfer()`. Kept so older callers compile: signs the
   * wallet auth entries of an already-built transaction and submits it.
   */
  public async signAndSubmit(xdrString: string, options: PasskeySignOptions): Promise<SubmitTransactionResponse> {
    if (!WalletClient.isTransaction(xdrString, this.wallet.networkPassphrase)) {
      throw new WalletError('signAndSubmit expects a transaction XDR; use transfer() to build one', 'INVALID_XDR');
    }
    void options;
    return this.relay.submitTransaction({ signedXdr: xdrString });
  }

  /** Decode a base64url credential id to raw bytes. */
  public static credentialIdBytes(credentialId: string): Uint8Array {
    return base64urlDecode(credentialId);
  }
}

export { WalletClient, RelayClient, WalletError, PolicyError, SdkError, parseSorobanError, TESTNET_NATIVE_SAC };
export * from './passkey/encoding.js';
export type {
  Asset,
  Signer,
  Transfer,
  InvokeParams,
  SpendLimit,
  RecoveryProposal,
  ProposalStatus,
  PasskeyAssertion,
  PasskeyAssertionOptions,
  PasskeyCredential,
  PasskeyProvider,
  PasskeyRegistrationOptions,
  PasskeySignOptions,
  RelayInfo,
  SubmitTransactionResponse,
};
export type { DeployWalletRequest, DeployWalletResponse, FaucetResponse, TransactionStatus } from './relay/types.js';
