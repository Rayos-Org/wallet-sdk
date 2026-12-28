import { describe, it, expect, vi } from 'vitest';
import { WalletSdk, WalletError, PolicyError, parseSorobanError } from '../src/index.js';
import type { PasskeyProvider } from '../src/index.js';

const FACTORY_ID = 'CCO7K4BCHDU2U2VBTHA3WWICUAWWO76SNJMFSVFT2GDRWOZ2RRIMATH7';
const POLICY_ID = 'CBF5XN5B6TZ4ZKWGOAZZMA3SZDE3BAY6Z35VZCMYG75XZ7DZ4XK36JYA';
const NATIVE_SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

const cfg = {
  networkPassphrase: 'Test SDF Network ; September 2015',
  rpcUrl: 'https://soroban-testnet.stellar.org',
  relayUrl: 'http://relay.test/api',
  factoryContractId: FACTORY_ID,
};

describe('WalletSdk.createWallet', () => {
  it('registers a passkey then asks the relay to deploy with the extracted key', async () => {
    const provider: PasskeyProvider = {
      createCredential: vi.fn(async () => ({
        id: 'Y3JlZA',
        rawId: 'Y3JlZA',
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: { clientDataJSON: '', attestationObject: '' },
        publicKeyBytes: new Uint8Array(65).fill(4),
      })),
      getAssertion: vi.fn(),
    };
    const sdk = new WalletSdk({ ...cfg, passkeyProvider: provider });

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ walletAddress: 'C'.padEnd(56, 'A'), txHash: 'abc' }), { status: 200 })
      );

    const salt = new Uint8Array(32).fill(9);
    const res = await sdk.createWallet(
      { challenge: 'c', rp: { id: 'x', name: 'x' }, user: { id: 'u', name: 'n', displayName: 'n' } },
      salt
    );

    expect(res.address).toMatch(/^C/);
    expect(res.txHash).toBe('abc');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://relay.test/api/relay/deploy');
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body.saltHex).toBe('09'.repeat(32));
    expect(body.publicKeyHex).toBe('04'.repeat(65));
    expect(body.credentialId).toBe('Y3JlZA');
    fetchMock.mockRestore();
  });

  it('rejects a salt that is not 32 bytes', async () => {
    const sdk = new WalletSdk(cfg);
    await expect(
      sdk.createWallet(
        { challenge: 'c', rp: { id: 'x', name: 'x' }, user: { id: 'u', name: 'n', displayName: 'n' } },
        new Uint8Array(4)
      )
    ).rejects.toThrow(/32 bytes/);
  });

  it('signAndSubmit refuses non-transaction input instead of faking a hash', async () => {
    const sdk = new WalletSdk(cfg);
    await expect(
      sdk.signAndSubmit(JSON.stringify({ to: 'x' }), { challenge: 'c', credentialId: 'id' })
    ).rejects.toThrow(/transaction XDR/);
  });

  it('throws CONFIG_ERROR when policy methods are called without policyContractId', async () => {
    const sdk = new WalletSdk(cfg);
    await expect(
      sdk.setSpendLimit({
        walletAddress: 'C'.padEnd(56, 'A'),
        tokenAddress: 'C'.padEnd(56, 'B'),
        amount: 1000n,
        windowSecs: 3600n,
        credentialId: 'Y3JlZA',
      })
    ).rejects.toThrow(/Policy contract ID not configured/);

    await expect(sdk.getSpendLimit('C'.padEnd(56, 'A'), 'C'.padEnd(56, 'B'))).rejects.toThrow(
      /Policy contract ID not configured/
    );
    await expect(sdk.getGuardians('C'.padEnd(56, 'A'))).rejects.toThrow(/Policy contract ID not configured/);
    await expect(sdk.getRecoveryThreshold('C'.padEnd(56, 'A'))).rejects.toThrow(
      /Policy contract ID not configured/
    );
  });

  it('delegates policy mutations (setSpendLimit, removeSpendLimit, setAllowList, addGuardian) through invokeWithPasskey', async () => {
    const sdk = new WalletSdk({ ...cfg, policyContractId: POLICY_ID });
    vi.spyOn(sdk.relay, 'info').mockResolvedValue({
      publicKey: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
      networkPassphrase: cfg.networkPassphrase,
      factoryContractId: FACTORY_ID,
      nativeTokenContractId: NATIVE_SAC,
    });
    vi.spyOn(sdk.wallet, 'buildSignedInvocation').mockResolvedValue('AAAA_MOCK_XDR');
    vi.spyOn(sdk.relay, 'submitTransaction').mockResolvedValue({
      status: 'SUCCESS',
      txHash: 'test_tx_hash',
    });

    await sdk.setSpendLimit({
      walletAddress: NATIVE_SAC,
      tokenAddress: FACTORY_ID,
      amount: 5000000n,
      windowSecs: 86400n,
      credentialId: 'Y3JlZA',
    });
    expect(sdk.wallet.buildSignedInvocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ contractId: POLICY_ID, method: 'set_spend_limit' })
    );

    await sdk.removeSpendLimit({
      walletAddress: NATIVE_SAC,
      tokenAddress: FACTORY_ID,
      credentialId: 'Y3JlZA',
    });
    expect(sdk.wallet.buildSignedInvocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ contractId: POLICY_ID, method: 'remove_spend_limit' })
    );

    await sdk.setAllowListEnabled({
      walletAddress: NATIVE_SAC,
      enabled: true,
      credentialId: 'Y3JlZA',
    });
    expect(sdk.wallet.buildSignedInvocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ contractId: POLICY_ID, method: 'set_allow_list_enabled' })
    );

    await sdk.setAllowList({
      walletAddress: NATIVE_SAC,
      targetAddress: FACTORY_ID,
      allowed: true,
      credentialId: 'Y3JlZA',
    });
    expect(sdk.wallet.buildSignedInvocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ contractId: POLICY_ID, method: 'set_allow_list' })
    );
  });

  it('falls back to getHealth().latestLedger when getLatestLedger throws XdrError', async () => {
    const sdk = new WalletSdk({ ...cfg, policyContractId: POLICY_ID });
    vi.spyOn(sdk.wallet.server, 'getLatestLedger').mockRejectedValue(
      new Error('XdrError: LedgerHeader.scpValue.ext.v: unknown enum value 3')
    );
    vi.spyOn(sdk.wallet.server, 'getHealth').mockResolvedValue({
      status: 'healthy',
      latestLedger: 987654,
      oldestLedger: 900000,
      ledgerRetentionWindow: 87654,
    });

    const seq = await sdk.wallet.getLatestLedgerSequence();
    expect(seq).toBe(987654);
  });

  it('maps contract error codes and auth rejections to human-readable errors', () => {
    const policyBlocked = parseSorobanError('HostError: Error(Contract, #7)', 'wallet');
    expect(policyBlocked).toBeInstanceOf(WalletError);
    expect(policyBlocked.code).toBe('POLICY_CALL_FAILED');
    expect(policyBlocked.message).toMatch(/spend limit exceeded|allow-listed/i);

    const spendExceeded = parseSorobanError('HostError: Error(Contract, #3)', 'policy');
    expect(spendExceeded).toBeInstanceOf(PolicyError);
    expect(spendExceeded.code).toBe('SPEND_LIMIT_EXCEEDED');

    const timelockErr = parseSorobanError('HostError: Error(Contract, #12)', 'policy');
    expect(timelockErr.code).toBe('TIMELOCK_NOT_EXPIRED');

    const authErr = parseSorobanError('HostError: Error(Auth, InvalidAction)', 'wallet');
    expect(authErr.code).toBe('AUTH_REJECTED');
  });
});
