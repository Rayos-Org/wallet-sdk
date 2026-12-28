import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { WalletError, parseSorobanError } from './errors.js';
import type { PasskeyProvider } from '../passkey/types.js';
import { base64urlDecode, base64urlEncode, derSignatureToRaw, hexEncode } from '../passkey/encoding.js';

export interface Signer {
  /** base64url credential id (the wallet's signer key). */
  credentialId: string;
  /** Uncompressed P-256 public key (65 bytes). */
  publicKeyBytes: Uint8Array;
  /** All passkey signers are equal weight in GuardianWallet. */
  weight: number;
}

export interface Asset {
  contractId: string;
}

export interface Transfer {
  /** Ledger close time (ISO). */
  at: string;
  ledger: number;
  txHash: string;
  from: string;
  to: string;
  /** Stroops. */
  amount: bigint;
  direction: 'in' | 'out';
}

export interface SpendLimit {
  amount: bigint;
  windowSecs: bigint;
  currentAccumulated: bigint;
  currentWindowStart: bigint;
}

export type ProposalStatus = 'active' | 'executed' | 'cancelled';

export interface RecoveryProposal {
  newCredentialId: string;
  newPublicKeyBytes: Uint8Array;
  approvals: string[];
  status: ProposalStatus;
  executeAfter: bigint;
}

export interface InvokeParams {
  walletAddress: string;
  contractId: string;
  method: string;
  args?: xdr.ScVal[];
  sponsorPublicKey: string;
  passkey?: PasskeyProvider;
  credentialId?: string;
  rpId?: string;
}

/** Native XLM Stellar Asset Contract on testnet. */
export const TESTNET_NATIVE_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

/** Read-only simulations need *a* source account; this one never has to exist. */
const SIMULATION_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export interface WalletClientConfig {
  networkPassphrase: string;
  rpcUrl: string;
  factoryContractId: string;
  nativeTokenContractId?: string;
  policyContractId?: string;
}

/**
 * Talks to the GuardianWallet / Factory / Policy contracts and the native token SAC
 * directly over Soroban RPC. Everything here is real network I/O.
 */
export class WalletClient {
  readonly server: rpc.Server;
  readonly networkPassphrase: string;
  readonly factoryContractId: string;
  readonly nativeTokenContractId: string;
  readonly policyContractId?: string;

  constructor(config: WalletClientConfig) {
    this.networkPassphrase = config.networkPassphrase;
    this.factoryContractId = config.factoryContractId;
    this.nativeTokenContractId = config.nativeTokenContractId ?? TESTNET_NATIVE_SAC;
    this.policyContractId = config.policyContractId;
    this.server = new rpc.Server(config.rpcUrl, { allowHttp: config.rpcUrl.startsWith('http://') });
  }

  /**
   * Fetch the latest ledger sequence safely, falling back to `getHealth().latestLedger`
   * if `getLatestLedger()` encounters an XDR protocol-header decoding mismatch.
   */
  public async getLatestLedgerSequence(): Promise<number> {
    try {
      const latest = await this.server.getLatestLedger();
      return latest.sequence;
    } catch {
      const health = await this.server.getHealth();
      if (typeof health.latestLedger === 'number' && health.latestLedger > 0) {
        return health.latestLedger;
      }
      throw new WalletError('Unable to determine latest ledger sequence from Soroban RPC', 'RPC_ERROR');
    }
  }

  /* ── reads ─────────────────────────────────────────────────────── */

  private async simulateRaw(
    contractId: string,
    method: string,
    errorHint: 'wallet' | 'policy' = 'wallet',
    ...args: xdr.ScVal[]
  ): Promise<xdr.ScVal> {
    const contract = new Contract(contractId);
    const tx = new TransactionBuilder(new Account(SIMULATION_SOURCE, '0'), {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw parseSorobanError(sim.error, errorHint);
    }
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
      throw new WalletError(`Simulation of ${method} returned no result`, 'SIMULATION_FAILED');
    }
    return sim.result.retval;
  }

  private async simulateRead<T>(
    contractId: string,
    method: string,
    errorHint: 'wallet' | 'policy' = 'wallet',
    ...args: xdr.ScVal[]
  ): Promise<T> {
    return scValToNative(await this.simulateRaw(contractId, method, errorHint, ...args)) as T;
  }

  /** Deterministic wallet address for a 32-byte salt (factory.predict_address). */
  public async predictAddress(saltBytes: Uint8Array): Promise<string> {
    if (saltBytes.length !== 32) throw new WalletError('Salt must be 32 bytes', 'INVALID_SALT');
    return this.simulateRead<string>(this.factoryContractId, 'predict_address', 'wallet', xdr.ScVal.scvBytes(saltBytes));
  }

  /** Read the PolicyContract address bound to this wallet (wallet.get_policy). */
  public async getPolicy(walletAddress: string): Promise<string | null> {
    if (!StrKey.isValidContract(walletAddress)) throw new WalletError('Invalid wallet address', 'INVALID_ADDRESS');
    try {
      const retval = await this.simulateRaw(walletAddress, 'get_policy', 'wallet');
      if (retval.type === 'scvVoid') return null;
      const addr = scValToNative(retval);
      return addr ? String(addr) : null;
    } catch {
      return null;
    }
  }

  /** Signers registered in the wallet contract (get_signers): Map<credential_id bytes, public_key bytes>. */
  public async getSigners(walletAddress: string): Promise<Signer[]> {
    const retval = await this.simulateRaw(walletAddress, 'get_signers', 'wallet');
    if (retval.type !== 'scvMap') throw new WalletError('get_signers returned a non-map value', 'UNEXPECTED_RESULT');
    return (retval.map ?? []).map((entry) => {
      if (entry.key.type !== 'scvBytes' || entry.val.type !== 'scvBytes') {
        throw new WalletError('get_signers entry is not bytes → bytes', 'UNEXPECTED_RESULT');
      }
      return {
        credentialId: base64urlEncode(new Uint8Array(entry.key.bytes.toBytes())),
        publicKeyBytes: new Uint8Array(entry.val.bytes.toBytes()),
        weight: 1,
      };
    });
  }

  /** Token balance in stroops (SAC `balance`). Works for C… and G… addresses. */
  public async getBalance(address: string, asset?: Asset): Promise<bigint> {
    const token = asset?.contractId ?? this.nativeTokenContractId;
    const bal = await this.simulateRead<bigint | number>(token, 'balance', 'wallet', new Address(address).toScVal());
    return BigInt(bal);
  }

  /** True once the wallet contract instance exists on the ledger. */
  public async walletExists(walletAddress: string): Promise<boolean> {
    try {
      await this.getSigners(walletAddress);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Recent native-token transfers touching `address`, from Soroban RPC events
   * (RPC retains roughly a week of history on testnet).
   */
  public async getRecentTransfers(address: string, limit = 25): Promise<Transfer[]> {
    const latestSeq = await this.getLatestLedgerSequence();
    const startLedger = Math.max(1, latestSeq - 17_280);
    const addrScVal = new Address(address).toScVal().toXdr('base64');
    const transferTopic = xdr.ScVal.scvSymbol('transfer').toXdr('base64');

    const collect = async (position: 'from' | 'to') => {
      const topics = position === 'from' ? [transferTopic, addrScVal, '*', '*'] : [transferTopic, '*', addrScVal, '*'];
      const filters = [{ type: 'contract' as const, contractIds: [this.nativeTokenContractId], topics: [topics] }];
      const events: rpc.Api.EventResponse[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 60; page++) {
        try {
          const res = cursor
            ? await this.server.getEvents({ cursor, filters, limit: 100 })
            : await this.server.getEvents({ startLedger, filters, limit: 100 });
          events.push(...(res.events ?? []));
          if (!res.cursor || events.length >= limit * 4) break;
          const cursorLedger = Number(BigInt(res.cursor.split('-')[0]) >> 32n);
          if (cursorLedger >= latestSeq) break;
          cursor = res.cursor;
        } catch {
          break;
        }
      }
      return events;
    };

    const [outgoing, incoming] = await Promise.all([collect('from'), collect('to')]);
    const seen = new Set<string>();
    const transfers: Transfer[] = [];
    for (const ev of [...outgoing, ...incoming]) {
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
      const topic = ev.topic.map((t) => scValToNative(t));
      const from = String(topic[1]);
      const to = String(topic[2]);
      const value = scValToNative(ev.value);
      const amount = BigInt(typeof value === 'object' && value !== null && 'amount' in value ? (value as any).amount : value);
      transfers.push({
        at: ev.ledgerClosedAt,
        ledger: ev.ledger,
        txHash: ev.txHash,
        from,
        to,
        amount,
        direction: from === address ? 'out' : 'in',
      });
    }
    return transfers.sort((a, b) => b.ledger - a.ledger).slice(0, limit);
  }

  /* ── writes ────────────────────────────────────────────────────── */

  /**
   * Generic contract invocation with Soroban passkey authorization and relay sponsorship.
   * Simulates the call, signs the wallet authorization entry using the passkey,
   * re-simulates with the signature to record footprints, and returns the assembled transaction XDR.
   */
  public async buildSignedInvocation(params: InvokeParams): Promise<string> {
    const { walletAddress, contractId, method, args = [], sponsorPublicKey, passkey, credentialId, rpId } = params;
    if (!StrKey.isValidContract(walletAddress)) throw new WalletError('Invalid wallet address', 'INVALID_ADDRESS');
    if (!StrKey.isValidContract(contractId)) throw new WalletError('Invalid contract address', 'INVALID_ADDRESS');

    const errorHint: 'wallet' | 'policy' = contractId === this.policyContractId ? 'policy' : 'wallet';
    const contract = new Contract(contractId);
    const source = await this.server.getAccount(sponsorPublicKey);

    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
      .addOperation(contract.call(method, ...args))
      .setTimeout(120)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw parseSorobanError(sim.error, errorHint);
    }
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
      throw new WalletError(`Simulation of ${method} returned no result`, 'SIMULATION_FAILED');
    }

    const latestSeq = sim.latestLedger ?? (await this.getLatestLedgerSequence());
    const validUntilLedger = Number(latestSeq) + 60; // ≈ 5 minutes

    const signedAuth = await Promise.all(
      sim.result.auth.map((entry) => {
        if (!passkey || !credentialId) return entry;
        return this.signAuthEntry(entry, walletAddress, validUntilLedger, passkey, credentialId, rpId);
      })
    );

    const op = tx.operations[0] as { func: xdr.HostFunction };
    const rebuilt = new TransactionBuilder(await this.server.getAccount(sponsorPublicKey), {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(Operation.invokeHostFunction({ func: op.func, auth: signedAuth }))
      .setTimeout(120)
      .build();

    const sim2 = await this.server.simulateTransaction(rebuilt);
    if (rpc.Api.isSimulationError(sim2)) {
      throw parseSorobanError(sim2.error, errorHint);
    }
    const assembled = rpc.assembleTransaction(rebuilt, sim2).build();
    return assembled.toXDR();
  }

  /**
   * Builds an unsigned native-token `transfer(from=wallet, to, amount)` with
   * the sponsor as the transaction source, and signs the wallet's Soroban
   * authorisation entry with the passkey. Returns the transaction XDR ready
   * for the sponsor (relay) to sign the envelope and submit.
   */
  public async buildSignedTransfer(params: {
    walletAddress: string;
    to: string;
    amount: bigint;
    sponsorPublicKey: string;
    passkey: PasskeyProvider;
    credentialId: string;
    rpId?: string;
    asset?: Asset;
  }): Promise<string> {
    const { walletAddress, to, amount, sponsorPublicKey, passkey, credentialId, rpId, asset } = params;
    if (!StrKey.isValidEd25519PublicKey(to) && !StrKey.isValidContract(to)) {
      throw new WalletError('Recipient must be a G… account or C… contract address', 'INVALID_ADDRESS');
    }
    if (amount <= 0n) throw new WalletError('Amount must be positive', 'INVALID_AMOUNT');

    const tokenContractId = asset?.contractId ?? this.nativeTokenContractId;
    return this.buildSignedInvocation({
      walletAddress,
      contractId: tokenContractId,
      method: 'transfer',
      args: [
        new Address(walletAddress).toScVal(),
        new Address(to).toScVal(),
        nativeToScVal(amount, { type: 'i128' }),
      ],
      sponsorPublicKey,
      passkey,
      credentialId,
      rpId,
    });
  }

  /** Read the spend limit for a wallet and token. */
  public async getSpendLimit(
    walletAddress: string,
    tokenAddress: string,
    policyContractId?: string
  ): Promise<SpendLimit | null> {
    const policyId = policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    try {
      const retval = await this.simulateRaw(
        policyId,
        'get_spend_limit',
        'policy',
        new Address(walletAddress).toScVal(),
        new Address(tokenAddress).toScVal()
      );
      if (retval.type === 'scvVoid') return null;
      const native = scValToNative(retval);
      if (!native) return null;
      return {
        amount: BigInt(native.amount),
        windowSecs: BigInt(native.window_secs),
        currentAccumulated: BigInt(native.current_accumulated),
        currentWindowStart: BigInt(native.current_window_start),
      };
    } catch {
      return null;
    }
  }

  /** Check if an address is registered as a guardian for a wallet. */
  public async isGuardian(
    walletAddress: string,
    guardianAddress: string,
    policyContractId?: string
  ): Promise<boolean> {
    const policyId = policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    try {
      const retval = await this.simulateRaw(
        policyId,
        'is_guardian',
        'policy',
        new Address(walletAddress).toScVal(),
        new Address(guardianAddress).toScVal()
      );
      return Boolean(scValToNative(retval));
    } catch {
      return false;
    }
  }

  /** Return all registered recovery guardian addresses for a wallet. */
  public async getGuardians(walletAddress: string, policyContractId?: string): Promise<string[]> {
    const policyId = policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    try {
      const list = await this.simulateRead<unknown[]>(
        policyId,
        'get_guardians',
        'policy',
        new Address(walletAddress).toScVal()
      );
      return Array.isArray(list) ? list.map((g) => String(g)) : [];
    } catch {
      return [];
    }
  }

  /** Read the wallet's configured recovery approval threshold. */
  public async getRecoveryThreshold(walletAddress: string, policyContractId?: string): Promise<number> {
    const policyId = policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    const val = await this.simulateRead<number>(
      policyId,
      'get_recovery_threshold',
      'policy',
      new Address(walletAddress).toScVal()
    );
    return Number(val);
  }

  /** Read the wallet's configured recovery timelock in seconds. */
  public async getRecoveryTimelock(walletAddress: string, policyContractId?: string): Promise<bigint> {
    const policyId = policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    const val = await this.simulateRead<bigint | number>(
      policyId,
      'get_recovery_timelock',
      'policy',
      new Address(walletAddress).toScVal()
    );
    return BigInt(val);
  }

  /** Check whether per-wallet allow-list enforcement is enabled. */
  public async isAllowListEnabled(walletAddress: string, policyContractId?: string): Promise<boolean> {
    const policyId = policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    try {
      const val = await this.simulateRead<boolean>(
        policyId,
        'is_allow_list_enabled',
        'policy',
        new Address(walletAddress).toScVal()
      );
      return Boolean(val);
    } catch {
      return false;
    }
  }

  /** Check whether a target contract is allow-listed for a wallet. */
  public async isAllowListed(
    walletAddress: string,
    targetAddress: string,
    policyContractId?: string
  ): Promise<boolean> {
    const policyId = policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    try {
      const val = await this.simulateRead<boolean>(
        policyId,
        'is_allow_listed',
        'policy',
        new Address(walletAddress).toScVal(),
        new Address(targetAddress).toScVal()
      );
      return Boolean(val);
    } catch {
      return false;
    }
  }

  /** Query the status of a recovery proposal on-chain. */
  public async getRecoveryStatus(
    walletAddress: string,
    proposalId: bigint,
    policyContractId?: string
  ): Promise<RecoveryProposal | null> {
    const policyId = policyContractId ?? this.policyContractId;
    if (!policyId) throw new WalletError('Policy contract ID not configured', 'CONFIG_ERROR');
    try {
      const retval = await this.simulateRaw(
        policyId,
        'get_recovery_status',
        'policy',
        new Address(walletAddress).toScVal(),
        nativeToScVal(proposalId, { type: 'u64' })
      );
      if (retval.type === 'scvVoid') return null;
      const native = scValToNative(retval);
      if (!native) return null;
      return {
        newCredentialId: hexEncode(new Uint8Array(native.new_credential_id)),
        newPublicKeyBytes: new Uint8Array(native.new_public_key),
        approvals: (native.approvals ?? []).map((a: any) => String(a)),
        status: typeof native.status === 'string' ? (native.status.toLowerCase() as ProposalStatus) : 'active',
        executeAfter: BigInt(native.execute_after),
      };
    } catch {
      return null;
    }
  }

  /** Sign one SorobanAuthorizationEntry addressed to the wallet with a passkey assertion. */
  private async signAuthEntry(
    entry: xdr.SorobanAuthorizationEntry,
    walletAddress: string,
    validUntilLedger: number,
    passkey: PasskeyProvider,
    credentialId: string,
    rpId?: string
  ): Promise<xdr.SorobanAuthorizationEntry> {
    const creds = entry.credentials;
    // Protocol 25+ issues AddressV2 credentials whose payload also commits to the address.
    const isV1 = creds.type === 'sorobanCredentialsAddress';
    const isV2 = creds.type === 'sorobanCredentialsAddressV2';
    if (!isV1 && !isV2) {
      return entry; // source-account credentials are covered by the sponsor's envelope signature
    }
    const addrCreds = isV1 ? creds.address : creds.addressV2;
    const entryAddress = Address.fromScAddress(addrCreds.address).toString();
    if (entryAddress !== walletAddress) return entry;

    const preimage = isV2
      ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
          new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
            networkId: hash(this.networkPassphrase),
            nonce: addrCreds.nonce,
            signatureExpirationLedger: validUntilLedger,
            address: addrCreds.address,
            invocation: entry.rootInvocation,
          })
        )
      : xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization({
            networkId: hash(this.networkPassphrase),
            nonce: addrCreds.nonce,
            signatureExpirationLedger: validUntilLedger,
            invocation: entry.rootInvocation,
          })
        );
    const payload = hash(preimage.toXdr());

    // The passkey signs clientDataJSON whose challenge == base64url(payload).
    const assertion = await passkey.getAssertion({
      challenge: base64urlEncode(payload),
      credentialId,
      rpId,
      userVerification: 'required',
    });

    const rawSig = derSignatureToRaw(base64urlDecode(assertion.response.signature));
    const entryOf = (key: string, bytes: Uint8Array) =>
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: xdr.ScVal.scvBytes(bytes) });
    // Keys must be sorted for a valid ScMap.
    const signature = xdr.ScVal.scvMap([
      entryOf('authenticator_data', base64urlDecode(assertion.response.authenticatorData)),
      entryOf('client_data_json', base64urlDecode(assertion.response.clientDataJSON)),
      entryOf('credential_id', base64urlDecode(assertion.rawId || credentialId)),
      entryOf('signature', rawSig),
    ]);

    const signedCreds = new xdr.SorobanAddressCredentials({
      address: addrCreds.address,
      nonce: addrCreds.nonce,
      signatureExpirationLedger: validUntilLedger,
      signature,
    });
    return new xdr.SorobanAuthorizationEntry({
      credentials: isV2
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(signedCreds)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(signedCreds),
      rootInvocation: entry.rootInvocation,
    });
  }

  /** Helpers exposed for the relay/deploy path. */
  public static encodeDeployArgs(saltBytes: Uint8Array, credentialId: string, publicKeyBytes: Uint8Array) {
    return {
      saltHex: hexEncode(saltBytes),
      credentialIdHex: hexEncode(base64urlDecode(credentialId)),
      publicKeyHex: hexEncode(publicKeyBytes),
    };
  }

  public static get testnetPassphrase(): string {
    return Networks.TESTNET;
  }

  public static isTransaction(xdrString: string, networkPassphrase: string): boolean {
    try {
      return TransactionBuilder.fromXDR(xdrString, networkPassphrase) instanceof Transaction;
    } catch {
      return false;
    }
  }
}
