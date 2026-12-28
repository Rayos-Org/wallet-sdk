export class SdkError extends Error {
  public readonly code: string;
  public readonly contractCode?: number;

  constructor(message: string, code: string, contractCode?: number) {
    super(message);
    this.name = 'SdkError';
    this.code = code;
    this.contractCode = contractCode;
  }
}

export class WalletError extends SdkError {
  constructor(message: string, code: string, contractCode?: number) {
    super(message, code, contractCode);
    this.name = 'WalletError';
  }

  /** Matches contracts/wallet/src/errors.rs #[repr(u32)] codes 1..10 */
  static fromContractError(code: number): WalletError {
    switch (code) {
      case 1:
        return new WalletError('Wallet contract is not initialized', 'NOT_INITIALIZED', code);
      case 2:
        return new WalletError('Wallet contract is already initialized', 'ALREADY_INITIALIZED', code);
      case 3:
        return new WalletError('Invalid WebAuthn passkey signature', 'INVALID_SIGNATURE', code);
      case 4:
        return new WalletError('Signer credential not registered on this wallet', 'SIGNER_NOT_FOUND', code);
      case 5:
        return new WalletError('Signer credential already exists on this wallet', 'SIGNER_ALREADY_EXISTS', code);
      case 6:
        return new WalletError('Unauthorized wallet action', 'UNAUTHORIZED', code);
      case 7:
        return new WalletError(
          'Transaction blocked by on-chain wallet policy (spend limit exceeded or contract not allow-listed)',
          'POLICY_CALL_FAILED',
          code
        );
      case 8:
        return new WalletError('Cannot remove the last remaining passkey signer', 'CANNOT_REMOVE_LAST_SIGNER', code);
      case 9:
        return new WalletError('Invalid P-256 public key (must be 65 bytes starting with 0x04)', 'INVALID_PUBLIC_KEY', code);
      case 10:
        return new WalletError('Invalid wallet invocation input or non-positive amount', 'INVALID_INPUT', code);
      default:
        return new WalletError(`Wallet contract error (code: ${code})`, 'UNKNOWN', code);
    }
  }
}

export class PolicyError extends SdkError {
  constructor(message: string, code: string, contractCode?: number) {
    super(message, code, contractCode);
    this.name = 'PolicyError';
  }

  /** Matches contracts/policy/src/errors.rs #[repr(u32)] codes 1..21 */
  static fromContractError(code: number): PolicyError {
    switch (code) {
      case 1:
        return new PolicyError('Policy contract is not initialized', 'NOT_INITIALIZED', code);
      case 2:
        return new PolicyError('Unauthorized policy modification', 'UNAUTHORIZED', code);
      case 3:
        return new PolicyError('Spend limit exceeded for current rolling window', 'SPEND_LIMIT_EXCEEDED', code);
      case 4:
        return new PolicyError('Session key has expired', 'SESSION_KEY_EXPIRED', code);
      case 5:
        return new PolicyError('Target contract is outside session key scope', 'SESSION_KEY_WRONG_SCOPE', code);
      case 6:
        return new PolicyError('Session key is missing or has been revoked', 'SESSION_KEY_REVOKED', code);
      case 7:
        return new PolicyError('Session key signature invalid', 'SESSION_KEY_INVALID_SIGNATURE', code);
      case 8:
        return new PolicyError('Target contract is not on the wallet allow-list', 'NOT_ALLOW_LISTED', code);
      case 9:
        return new PolicyError('Address is not a valid active guardian for this wallet', 'INVALID_GUARDIAN', code);
      case 10:
        return new PolicyError('Recovery proposal not found', 'PROPOSAL_NOT_FOUND', code);
      case 11:
        return new PolicyError('Guardian has already approved this proposal', 'ALREADY_APPROVED', code);
      case 12:
        return new PolicyError('Recovery timelock has not expired yet', 'TIMELOCK_NOT_EXPIRED', code);
      case 13:
        return new PolicyError('Not enough active guardian approvals to execute recovery', 'NOT_ENOUGH_APPROVALS', code);
      case 14:
        return new PolicyError('Recovery proposal is no longer active', 'PROPOSAL_NOT_ACTIVE', code);
      case 15:
        return new PolicyError('Policy contract is already initialized', 'ALREADY_INITIALIZED', code);
      case 16:
        return new PolicyError('Invalid policy input (check positive amounts or minimum window >= 60s)', 'INVALID_INPUT', code);
      case 17:
        return new PolicyError('Address is already registered as a guardian', 'GUARDIAN_ALREADY_EXISTS', code);
      case 18:
        return new PolicyError('Maximum guardian cap (10) reached for this wallet', 'TOO_MANY_GUARDIANS', code);
      case 19:
        return new PolicyError('Invalid recovery threshold (must be between 1 and guardian count)', 'INVALID_THRESHOLD', code);
      case 20:
        return new PolicyError('Invalid recovery timelock (must be between 60s and 30 days)', 'INVALID_TIMELOCK', code);
      case 21:
        return new PolicyError('Invalid P-256 public key (must be 65 bytes starting with 0x04)', 'INVALID_PUBLIC_KEY', code);
      default:
        return new PolicyError(`Policy contract error (code: ${code})`, 'UNKNOWN', code);
    }
  }
}

/**
 * Extract Soroban contract error codes or Auth failures from RPC simulation strings
 * into human-readable typed SDK errors.
 */
export function parseSorobanError(
  rawError: string,
  hint: 'wallet' | 'policy' = 'wallet'
): WalletError | PolicyError {
  const contractMatch = rawError.match(/Error\(Contract,\s*#(\d+)\)/);
  if (contractMatch) {
    const code = Number(contractMatch[1]);
    return hint === 'policy'
      ? PolicyError.fromContractError(code)
      : WalletError.fromContractError(code);
  }

  if (rawError.includes('Error(Auth, InvalidAction)')) {
    return new WalletError(
      'Authorization rejected on-chain: passkey signature failed or transaction violated your wallet spend limit / allow-list policy',
      'AUTH_REJECTED'
    );
  }

  return new WalletError(`Soroban simulation failed: ${rawError}`, 'SIMULATION_FAILED');
}
