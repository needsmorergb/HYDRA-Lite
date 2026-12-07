// Shared contracts between scouts, trader, cage, executor and exits. Change only with the lead.

export type AssetKind = 'spot' | 'stock' | 'perp';

/** Which scout wrote a candidate. The spot team has two workers sharing one stream. */
export type ScoutName = 'spot-discovery' | 'spot-verify' | 'stocks' | 'perps';

/** Every number a scout read, with the CoinGecko endpoint it came from, so the trader can cite it. */
export interface Evidence {
  endpoint: string; // e.g. "/onchain/networks/solana/tokens/{addr}/info"
  field: string; // e.g. "gt_score"
  value: number | string | boolean | null;
}

export interface Candidate {
  id: string; // `${kind}:${mint or perp symbol}`
  kind: AssetKind;
  symbol: string;
  name: string;
  /** Solana mint (spot, stock). Null for perps. */
  mint: string | null;
  /** Deepest Solana pool address, when known. */
  pool: string | null;
  /** Perp market id from CoinGecko /derivatives (e.g. "SOL-PERP@drift"), null otherwise. */
  perpMarket: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  /**
   * Spot: 'new' after discovery, 'verified' / 'rejected' after spot-verify.
   * Stocks and perps are written 'verified' by their scout.
   */
  status: 'new' | 'verified' | 'rejected';
  rejectReason: string | null;
  /** Scout's own 0..100 ranking signal. Not a trading decision. */
  score: number;
  evidence: Evidence[];
  source: ScoutName;
  firstSeenAt: number; // ms epoch
  updatedAt: number;
}

export type Side = 'long' | 'short'; // short only for perps

export interface Proposal {
  id: string;
  candidateId: string;
  action: 'enter' | 'exit';
  side: Side;
  sizeUsd: number;
  /** Trader's reason; must cite evidence numbers. */
  reason: string;
  positionId: string | null; // for exits
  createdAt: number;
}

export interface CageVerdict {
  proposalId: string;
  allowed: boolean;
  /** Stable machine code, e.g. "max_positions", "low_liquidity", "price_gap". */
  code: string;
  detail: string;
  /** Size after caps (may be smaller than proposed). */
  sizeUsd: number;
}

export type Mode = 'paper' | 'real';

export interface Position {
  id: string;
  candidateId: string;
  kind: AssetKind;
  symbol: string;
  mint: string | null;
  perpMarket: string | null;
  side: Side;
  mode: Mode;
  sizeUsd: number;
  qty: number;
  entryPrice: number;
  status: 'open' | 'closed';
  exitPrice: number | null;
  exitReason: string | null;
  pnlUsd: number | null;
  entryTx: string | null; // real mode only
  exitTx: string | null;
  openedAt: number;
  closedAt: number | null;
}

/** One executor for both money modes (paper = quote-priced fill, real = signed Jupiter swap). */
export interface Executor {
  buy(c: Candidate, sizeUsd: number): Promise<{ price: number; qty: number; tx: string | null }>;
  sell(p: Position): Promise<{ price: number; tx: string | null }>;
}
