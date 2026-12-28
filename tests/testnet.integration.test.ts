// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { WalletClient } from '../src/index.js';

/**
 * Live reads against Stellar testnet, exercising the real v2.1 contracts deployed
 * by wallet-contracts/scripts/deploy_testnet.sh. Set SKIP_TESTNET=1 to skip
 * when offline.
 */
const FACTORY = 'CCO7K4BCHDU2U2VBTHA3WWICUAWWO76SNJMFSVFT2GDRWOZ2RRIMATH7';
const POLICY = 'CBF5XN5B6TZ4ZKWGOAZZMA3SZDE3BAY6Z35VZCMYG75XZ7DZ4XK36JYA';
// Wallet deployed and verified in Phase 1 Part 2 (with spend limit + 1 guardian configured)
const KNOWN_WALLET = 'CDD4KNFQAMRFUOOJUFRK43PYUBM7WAHBLWDRMYUV5T75PHYNCNPDRZCL';

const run = process.env.SKIP_TESTNET ? describe.skip : describe;

run('testnet (live)', () => {
  const client = new WalletClient({
    networkPassphrase: 'Test SDF Network ; September 2015',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    factoryContractId: FACTORY,
    policyContractId: POLICY,
  });

  it('predict_address is deterministic for a 32-byte salt', async () => {
    const salt = new Uint8Array(32);
    salt[31] = 0xaa;
    const first = await client.predictAddress(salt);
    const second = await client.predictAddress(salt);
    expect(first).toMatch(/^C[A-Z2-7]{55}$/);
    expect(first).toBe(second);
  }, 30_000);

  it('get_policy confirms the factory bound PolicyContract on-chain', async () => {
    const bound = await client.getPolicy(KNOWN_WALLET);
    expect(bound).toBe(POLICY);
  }, 30_000);

  it('get_signers returns the registered passkey signer', async () => {
    const signers = await client.getSigners(KNOWN_WALLET);
    expect(signers).toHaveLength(1);
    expect(signers[0].publicKeyBytes).toHaveLength(65);
    expect(signers[0].publicKeyBytes[0]).toBe(0x04);
  }, 30_000);

  it('getGuardians and getSpendLimit read real on-chain policy state', async () => {
    const guardians = await client.getGuardians(KNOWN_WALLET);
    expect(guardians).toContain('GAMHNZ6QDGUP5ONSGJOP5BLYLZFISEA4JZWUGXNHPHIAPEYNZBKTTLV6');

    const limit = await client.getSpendLimit(KNOWN_WALLET, client.nativeTokenContractId);
    expect(limit).not.toBeNull();
    expect(limit!.amount).toBe(100_000_000n); // 10 XLM
  }, 30_000);

  it('getLatestLedgerSequence resolves cleanly against live testnet', async () => {
    const seq = await client.getLatestLedgerSequence();
    expect(seq).toBeGreaterThan(0);
  }, 30_000);

  it('native balance reads as a bigint', async () => {
    const bal = await client.getBalance(KNOWN_WALLET);
    expect(typeof bal).toBe('bigint');
    expect(bal >= 0n).toBe(true);
  }, 30_000);

  it('walletExists distinguishes deployed vs random contract ids', async () => {
    expect(await client.walletExists(KNOWN_WALLET)).toBe(true);
    expect(await client.walletExists('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(false);
  }, 30_000);
});
