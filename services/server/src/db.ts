import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, unlinkSync } from "fs";
import { dirname, join } from "path";

// ── Types ─────────────────────────────────────────────────

export interface MatchRecord {
  id: string;
  sessionId: number;
  roomName: string;
  player1: string;
  player2: string;
  wallet1: string;
  wallet2: string;
  winner: number;
  scores: [number, number];
  timestamp: number;
  proofStatus: "none" | "pending" | "proving" | "verified" | "settled";
  roomId: string;
  mode: string;
  proofArtifacts?: { seal: string; journal: string; imageId: string };
  matchStartTime?: number;
  proofRequestedAt?: number;
  proofCompletedAt?: number;
  proofSource?: string;
  startTxHash?: string;
  settleTxHash?: string;
  wallet1Verified?: boolean;
  wallet2Verified?: boolean;
  transcriptCid?: string;
  boundlessRequestId?: string;
  boundlessTxHash?: string;
}

export interface LeaderboardEntry {
  name: string;
  elo: number;
  wins: number;
  losses: number;
}

export interface ProofArtifacts {
  seal: string;
  journal: string;
  imageId: string;
}

// ── Database init ─────────────────────────────────────────

const DATA_DIR = join(dirname(import.meta.dir), "data");
mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(join(DATA_DIR, "chickenz.db"));
db.exec("PRAGMA journal_mode=WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    session_id INTEGER,
    room_name TEXT,
    player1 TEXT,
    player2 TEXT,
    wallet1 TEXT DEFAULT '',
    wallet2 TEXT DEFAULT '',
    winner INTEGER,
    score1 INTEGER,
    score2 INTEGER,
    timestamp INTEGER,
    proof_status TEXT DEFAULT 'none',
    proof_seal TEXT,
    proof_journal TEXT,
    proof_image_id TEXT,
    room_id TEXT,
    mode TEXT DEFAULT 'casual'
  );

  CREATE TABLE IF NOT EXISTS player_stats (
    username TEXT PRIMARY KEY,
    elo INTEGER DEFAULT 1000,
    wins INTEGER DEFAULT 0,
    losses INTEGER DEFAULT 0
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS casual_elo (
    username TEXT PRIMARY KEY,
    elo INTEGER DEFAULT 800,
    games_played INTEGER DEFAULT 0,
    last_updated INTEGER
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS world_totals (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0
  )
`);

// ── Schema migrations ─────────────────────────────────────
// Tracked via PRAGMA user_version. Each entry maps to a version number (1-based).
// Existing DBs with untracked columns will have try-catch applied, then version set.
const migrations = [
  "ALTER TABLE matches ADD COLUMN match_start_time INTEGER",
  "ALTER TABLE matches ADD COLUMN proof_requested_at INTEGER",
  "ALTER TABLE matches ADD COLUMN proof_completed_at INTEGER",
  "ALTER TABLE matches ADD COLUMN proof_source TEXT",
  "ALTER TABLE matches ADD COLUMN start_tx_hash TEXT",
  "ALTER TABLE matches ADD COLUMN settle_tx_hash TEXT",
  "ALTER TABLE matches ADD COLUMN wallet1_verified INTEGER DEFAULT 0",
  "ALTER TABLE matches ADD COLUMN wallet2_verified INTEGER DEFAULT 0",
  "ALTER TABLE matches ADD COLUMN transcript_data TEXT",
  "ALTER TABLE matches ADD COLUMN transcript_cid TEXT",
  "ALTER TABLE matches ADD COLUMN boundless_request_id TEXT",
  "ALTER TABLE matches ADD COLUMN boundless_tx_hash TEXT",
  "ALTER TABLE matches ADD COLUMN bot_vs_bot INTEGER DEFAULT 0",
  "ALTER TABLE matches ADD COLUMN prover_transcript_data TEXT",
  "ALTER TABLE matches ADD COLUMN match_status TEXT DEFAULT 'completed'",
  "CREATE INDEX IF NOT EXISTS idx_matches_timestamp ON matches(timestamp)",
  "CREATE INDEX IF NOT EXISTS idx_player_stats_elo ON player_stats(elo)",
];

{
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  const currentVersion = row.user_version;
  for (let i = currentVersion; i < migrations.length; i++) {
    try {
      db.exec(migrations[i]!);
    } catch {
      /* column already exists on pre-versioned databases */
    }
  }
  if (currentVersion < migrations.length) {
    db.exec(`PRAGMA user_version=${migrations.length}`);
  }
}

// ── Prepared statements ───────────────────────────────────

const stmtInsert = db.prepare(`
  INSERT OR REPLACE INTO matches (id, session_id, room_name, player1, player2, wallet1, wallet2, winner, score1, score2, timestamp, proof_status, room_id, mode, start_tx_hash, settle_tx_hash, match_status)
  VALUES ($id, $sessionId, $roomName, $player1, $player2, $wallet1, $wallet2, $winner, $score1, $score2, $timestamp, $proofStatus, $roomId, $mode, $startTxHash, $settleTxHash, 'completed')
`);

const stmtInsertDraft = db.prepare(`
  INSERT OR IGNORE INTO matches (id, session_id, room_name, player1, player2, wallet1, wallet2, winner, score1, score2, timestamp, proof_status, room_id, mode, match_start_time, match_status)
  VALUES ($id, $sessionId, $roomName, $player1, $player2, $wallet1, $wallet2, -1, 0, 0, $now, 'none', $roomId, $mode, $matchStartTime, 'in_progress')
`);

const stmtAbandonStale = db.prepare(`
  UPDATE matches SET match_status = 'abandoned' WHERE match_status = 'in_progress'
`);

const stmtUpdateProof = db.prepare(`
  UPDATE matches SET proof_status = $status, proof_seal = $seal, proof_journal = $journal, proof_image_id = $imageId
  WHERE id = $id
`);

const stmtUpdateStatus = db.prepare(`
  UPDATE matches SET proof_status = $status WHERE id = $id
`);

const stmtGetRecent = db.prepare(`
  SELECT * FROM matches ORDER BY timestamp DESC LIMIT $limit
`);

const stmtGetById = db.prepare(`
  SELECT * FROM matches WHERE id = $id
`);

const stmtUpsertPlayer = db.prepare(`
  INSERT INTO player_stats (username, elo, wins, losses) VALUES ($username, $elo, $wins, $losses)
  ON CONFLICT(username) DO UPDATE SET elo = $elo, wins = $wins, losses = $losses
`);

const stmtGetPlayer = db.prepare(`
  SELECT * FROM player_stats WHERE username = $username
`);

const stmtLeaderboard = db.prepare(`
  SELECT * FROM player_stats ORDER BY elo DESC LIMIT $limit
`);

// ── SQLite row shapes ─────────────────────────────────────

interface MatchRow {
  id: string;
  session_id: number;
  room_name: string;
  player1: string;
  player2: string;
  wallet1: string;
  wallet2: string;
  winner: number;
  score1: number;
  score2: number;
  timestamp: number;
  proof_status: string;
  proof_seal: string | null;
  proof_journal: string | null;
  proof_image_id: string | null;
  room_id: string;
  mode: string;
  match_start_time: number | null;
  proof_requested_at: number | null;
  proof_completed_at: number | null;
  proof_source: string | null;
  start_tx_hash: string | null;
  settle_tx_hash: string | null;
  wallet1_verified: number;
  wallet2_verified: number;
  transcript_data: string | null;
  transcript_cid: string | null;
  boundless_request_id: string | null;
  boundless_tx_hash: string | null;
}

interface PlayerRow {
  username: string;
  elo: number;
  wins: number;
  losses: number;
}

interface TranscriptRow {
  transcript_data: string | null;
}

// ── Helpers ───────────────────────────────────────────────

const VALID_PROOF_STATUSES = new Set(["none", "pending", "proving", "verified", "settled"]);

function rowToMatch(row: MatchRow): MatchRecord {
  const record: MatchRecord = {
    id: row.id,
    sessionId: row.session_id,
    roomName: row.room_name,
    player1: row.player1,
    player2: row.player2,
    wallet1: row.wallet1 || "",
    wallet2: row.wallet2 || "",
    winner: row.winner,
    scores: [row.score1, row.score2],
    timestamp: row.timestamp,
    proofStatus: VALID_PROOF_STATUSES.has(row.proof_status) ? (row.proof_status as MatchRecord["proofStatus"]) : "none",
    roomId: row.room_id,
    mode: row.mode,
  };
  if (row.proof_seal && row.proof_journal && row.proof_image_id) {
    record.proofArtifacts = {
      seal: row.proof_seal,
      journal: row.proof_journal,
      imageId: row.proof_image_id,
    };
  }
  if (row.match_start_time) record.matchStartTime = row.match_start_time;
  if (row.proof_requested_at) record.proofRequestedAt = row.proof_requested_at;
  if (row.proof_completed_at) record.proofCompletedAt = row.proof_completed_at;
  if (row.proof_source) record.proofSource = row.proof_source;
  if (row.start_tx_hash) record.startTxHash = row.start_tx_hash;
  if (row.settle_tx_hash) record.settleTxHash = row.settle_tx_hash;
  record.wallet1Verified = !!row.wallet1_verified;
  record.wallet2Verified = !!row.wallet2_verified;
  if (row.transcript_cid) record.transcriptCid = row.transcript_cid;
  if (row.boundless_request_id) record.boundlessRequestId = row.boundless_request_id;
  if (row.boundless_tx_hash) record.boundlessTxHash = row.boundless_tx_hash;
  return record;
}

// ── Match CRUD ────────────────────────────────────────────

export function generateMatchId(): string {
  return `match-${crypto.randomUUID()}`;
}

export function insertMatch(record: MatchRecord): void {
  stmtInsert.run({
    $id: record.id,
    $sessionId: record.sessionId,
    $roomName: record.roomName,
    $player1: record.player1,
    $player2: record.player2,
    $wallet1: record.wallet1,
    $wallet2: record.wallet2,
    $winner: record.winner,
    $score1: record.scores[0],
    $score2: record.scores[1],
    $timestamp: record.timestamp,
    $proofStatus: record.proofStatus,
    $roomId: record.roomId,
    $mode: record.mode,
    $startTxHash: record.startTxHash || null,
    $settleTxHash: record.settleTxHash || null,
  });
}

/**
 * Write a minimal "in_progress" record when a match begins.
 * If the server crashes before the match ends, this record remains with match_status='in_progress'.
 * Replaced atomically by insertMatch() when the match completes normally.
 */
export function insertMatchDraft(
  matchId: string,
  player1: string,
  player2: string,
  wallet1: string,
  wallet2: string,
  roomId: string,
  roomName: string,
  sessionId: number,
  mode: string,
  matchStartTime: number,
): void {
  stmtInsertDraft.run({
    $id: matchId,
    $sessionId: sessionId,
    $roomName: roomName,
    $player1: player1,
    $player2: player2,
    $wallet1: wallet1,
    $wallet2: wallet2,
    $roomId: roomId,
    $mode: mode,
    $matchStartTime: matchStartTime,
    $now: Date.now(),
  });
}

/**
 * On server startup, mark any matches that were never completed as 'abandoned'.
 * Returns the number of records updated.
 */
export function abandonStaleMatches(): number {
  return stmtAbandonStale.run().changes;
}

export function updateProofStatus(
  matchId: string,
  status: MatchRecord["proofStatus"],
  artifacts?: ProofArtifacts,
): void {
  if (artifacts) {
    stmtUpdateProof.run({
      $id: matchId,
      $status: status,
      $seal: artifacts.seal,
      $journal: artifacts.journal,
      $imageId: artifacts.imageId,
    });
  } else {
    stmtUpdateStatus.run({ $id: matchId, $status: status });
  }
}

export function getRecentMatches(limit: number = 50): MatchRecord[] {
  const rows = stmtGetRecent.all({ $limit: limit }) as MatchRow[];
  return rows.map(rowToMatch);
}

export function getMatchById(id: string): MatchRecord | null {
  const row = stmtGetById.get({ $id: id }) as MatchRow | null;
  if (!row) return null;
  return rowToMatch(row);
}

// ── ELO ───────────────────────────────────────────────────

const K = 32;
const DEFAULT_ELO = 1000;

function expectedScore(ratingA: number, ratingB: number): number {
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
}

function getOrCreatePlayer(username: string): { elo: number; wins: number; losses: number } {
  const row = stmtGetPlayer.get({ $username: username }) as PlayerRow | null;
  if (row) return { elo: row.elo, wins: row.wins, losses: row.losses };
  return { elo: DEFAULT_ELO, wins: 0, losses: 0 };
}

export function updateElo(winnerName: string, loserName: string): { winnerElo: number; loserElo: number } {
  const winner = getOrCreatePlayer(winnerName);
  const loser = getOrCreatePlayer(loserName);

  const expectedW = expectedScore(winner.elo, loser.elo);
  const expectedL = expectedScore(loser.elo, winner.elo);

  winner.elo = Math.round(winner.elo + K * (1 - expectedW));
  loser.elo = Math.max(0, Math.round(loser.elo + K * (0 - expectedL)));
  winner.wins++;
  loser.losses++;

  stmtUpsertPlayer.run({ $username: winnerName, $elo: winner.elo, $wins: winner.wins, $losses: winner.losses });
  stmtUpsertPlayer.run({ $username: loserName, $elo: loser.elo, $wins: loser.wins, $losses: loser.losses });

  return { winnerElo: winner.elo, loserElo: loser.elo };
}

export function getLeaderboard(limit: number = 20): LeaderboardEntry[] {
  const rows = stmtLeaderboard.all({ $limit: limit }) as PlayerRow[];
  return rows.map((r) => ({ name: r.username, elo: r.elo, wins: r.wins, losses: r.losses }));
}

export function getPlayerStats(name: string): LeaderboardEntry | null {
  const row = stmtGetPlayer.get({ $username: name }) as PlayerRow | null;
  if (!row) return null;
  return { name: row.username, elo: row.elo, wins: row.wins, losses: row.losses };
}

// ── Timeline update functions ────────────────────────────

const stmtUpdateStartTx = db.prepare(`UPDATE matches SET start_tx_hash = $hash WHERE id = $id`);
const stmtUpdateSettleTx = db.prepare(`UPDATE matches SET settle_tx_hash = $hash WHERE id = $id`);
const stmtUpdateProofTimestamps = db.prepare(`
  UPDATE matches SET proof_requested_at = $requestedAt, proof_completed_at = $completedAt, proof_source = $source
  WHERE id = $id
`);
const stmtUpdateMatchStartTime = db.prepare(`UPDATE matches SET match_start_time = $time WHERE id = $id`);
const stmtUpdateWalletVerified = db.prepare(`
  UPDATE matches SET wallet1_verified = $w1, wallet2_verified = $w2 WHERE id = $id
`);

export function updateStartTxHash(matchId: string, hash: string) {
  stmtUpdateStartTx.run({ $id: matchId, $hash: hash });
}

export function updateSettleTxHash(matchId: string, hash: string) {
  stmtUpdateSettleTx.run({ $id: matchId, $hash: hash });
}

export function updateProofTimestamps(matchId: string, requestedAt: number, completedAt: number, source: string) {
  stmtUpdateProofTimestamps.run({
    $id: matchId,
    $requestedAt: requestedAt,
    $completedAt: completedAt,
    $source: source,
  });
}

export function updateMatchStartTime(matchId: string, time: number) {
  stmtUpdateMatchStartTime.run({ $id: matchId, $time: time });
}

export function updateWalletVerified(matchId: string, w1: boolean, w2: boolean) {
  stmtUpdateWalletVerified.run({ $id: matchId, $w1: w1 ? 1 : 0, $w2: w2 ? 1 : 0 });
}

// ── Transcript storage ──────────────────────────────────

const stmtSaveTranscript = db.prepare(`UPDATE matches SET transcript_data = $data WHERE id = $id`);
const stmtGetTranscript = db.prepare(
  `SELECT transcript_data FROM matches WHERE room_id = $roomId ORDER BY timestamp DESC LIMIT 1`,
);

// Index for fast transcript lookup by room_id
try {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_matches_room_id ON matches(room_id)`);
} catch {
  /* already exists */
}

export function saveTranscript(matchId: string, data: object) {
  stmtSaveTranscript.run({ $id: matchId, $data: JSON.stringify(data) });
}

export function getTranscriptByRoomId(roomId: string): object | null {
  const row = stmtGetTranscript.get({ $roomId: roomId }) as TranscriptRow | null;
  if (!row?.transcript_data) return null;
  try {
    return JSON.parse(row.transcript_data);
  } catch {
    return null;
  }
}

const stmtGetTranscriptById = db.prepare(`SELECT transcript_data FROM matches WHERE id = $id`);

export function getTranscriptByMatchId(matchId: string): object | null {
  const row = stmtGetTranscriptById.get({ $id: matchId }) as TranscriptRow | null;
  if (!row?.transcript_data) return null;
  try {
    return JSON.parse(row.transcript_data);
  } catch (err) {
    console.error("[db] Failed to parse transcript for match", matchId, err);
    return null;
  }
}

const stmtSaveProverTranscript = db.prepare(`UPDATE matches SET prover_transcript_data = $data WHERE id = $id`);
const stmtGetProverTranscript = db.prepare(`SELECT prover_transcript_data FROM matches WHERE id = $id`);

export function saveProverTranscript(matchId: string, data: object) {
  stmtSaveProverTranscript.run({ $id: matchId, $data: JSON.stringify(data) });
}

export function getProverTranscript(matchId: string): object | null {
  const row = stmtGetProverTranscript.get({ $id: matchId }) as { prover_transcript_data: string | null } | null;
  if (!row?.prover_transcript_data) return null;
  try {
    return JSON.parse(row.prover_transcript_data);
  } catch {
    return null;
  }
}

// ── IPFS transcript CID ─────────────────────────────────

const stmtUpdateTranscriptCid = db.prepare(`UPDATE matches SET transcript_cid = $cid WHERE id = $id`);

export function updateTranscriptCid(matchId: string, cid: string) {
  stmtUpdateTranscriptCid.run({ $id: matchId, $cid: cid });
}

// ── Boundless request ID ─────────────────────────────────

const stmtUpdateBoundlessRequestId = db.prepare(`UPDATE matches SET boundless_request_id = $rid WHERE id = $id`);

export function updateBoundlessRequestId(matchId: string, requestId: string) {
  stmtUpdateBoundlessRequestId.run({ $id: matchId, $rid: requestId });
}

const stmtUpdateBoundlessTxHash = db.prepare(`UPDATE matches SET boundless_tx_hash = $hash WHERE id = $id`);

export function updateBoundlessTxHash(matchId: string, txHash: string) {
  stmtUpdateBoundlessTxHash.run({ $id: matchId, $hash: txHash });
}

// ── Bot-vs-bot match tracking + transcript pruning ──────

const stmtMarkBotVsBot = db.prepare(`UPDATE matches SET bot_vs_bot = 1 WHERE id = $id`);

export function markBotVsBot(matchId: string) {
  stmtMarkBotVsBot.run({ $id: matchId });
}

const stmtPruneBotTranscripts = db.prepare(`
  UPDATE matches SET transcript_data = NULL
  WHERE bot_vs_bot = 1 AND transcript_data IS NOT NULL
  AND id NOT IN (
    SELECT id FROM matches WHERE bot_vs_bot = 1 AND transcript_data IS NOT NULL
    ORDER BY timestamp DESC LIMIT 100
  )
`);

export function pruneBotVsBotTranscripts() {
  stmtPruneBotTranscripts.run();
}

// ── Casual ELO ───────────────────────────────────────────

const CASUAL_DEFAULT_ELO = 800;
const CASUAL_K = 24;

const stmtGetCasualElo = db.prepare(`SELECT elo FROM casual_elo WHERE username = $username`);
const stmtGetCasualRow = db.prepare(`SELECT elo, games_played FROM casual_elo WHERE username = $username`);
const stmtUpsertCasualElo = db.prepare(`
  INSERT INTO casual_elo (username, elo, games_played, last_updated) VALUES ($username, $elo, $gamesPlayed, $lastUpdated)
  ON CONFLICT(username) DO UPDATE SET elo = $elo, games_played = $gamesPlayed, last_updated = $lastUpdated
`);

interface CasualEloRow {
  elo: number;
}

export function getCasualElo(username: string): number {
  const row = stmtGetCasualElo.get({ $username: username }) as CasualEloRow | null;
  return row?.elo ?? CASUAL_DEFAULT_ELO;
}

export function updateCasualElo(username: string, won: boolean, opponentElo: number): number {
  const existing = stmtGetCasualRow.get({ $username: username }) as { elo: number; games_played: number } | null;
  const currentElo = existing?.elo ?? CASUAL_DEFAULT_ELO;
  const expected = 1 / (1 + Math.pow(10, (opponentElo - currentElo) / 400));
  const actual = won ? 1 : 0;
  const newElo = Math.max(0, Math.round(currentElo + CASUAL_K * (actual - expected)));

  const gamesPlayed = (existing?.games_played ?? 0) + 1;

  stmtUpsertCasualElo.run({
    $username: username,
    $elo: newElo,
    $gamesPlayed: gamesPlayed,
    $lastUpdated: Date.now(),
  });

  return newElo;
}

// ── Scheduled backup ──────────────────────────────────────

const BACKUP_DIR = join(DATA_DIR, "backups");
const MAX_BACKUPS = 7; // keep one week of daily backups

/** Write a binary copy of the database to the backups directory. */
export function backupDatabase(): void {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const dest = join(BACKUP_DIR, `chickenz-${date}.db`);
  const data = db.serialize();
  Bun.write(dest, data).catch(() => {
    // Best-effort — do not crash server on backup failure
  });

  // Prune old backups (keep MAX_BACKUPS most recent)
  try {
    const files = readdirSync(BACKUP_DIR)
      .filter((f) => f.startsWith("chickenz-") && f.endsWith(".db"))
      .sort();
    for (let i = 0; i < files.length - MAX_BACKUPS; i++) {
      try {
        unlinkSync(join(BACKUP_DIR, files[i]!));
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

// ── World totals (the title screen's running counts, from every match on every site) ──

/** Each count's most per match: a report above it is capped, so one client can't inflate a total far. */
export const TALLY_CAPS: Record<string, number> = {
  matches: 1,
  kos: 300,
  doubleJumps: 5000,
  taunts: 2000,
  metres: 100000,
  damage: 100000,
  players: 1,
};

const stmtAddTotal = db.prepare(
  "INSERT INTO world_totals (key, value) VALUES ($key, $by) ON CONFLICT(key) DO UPDATE SET value = value + $by",
);
const stmtTotals = db.prepare("SELECT key, value FROM world_totals");

/** Adds one match's counts; unknown keys, non-numbers and non-positive values are ignored. */
export const addTally = db.transaction((tally: Record<string, unknown>): void => {
  for (const [key, cap] of Object.entries(TALLY_CAPS)) {
    const n = Math.floor(Number(tally[key]));
    if (Number.isFinite(n) && n > 0) stmtAddTotal.run({ $key: key, $by: Math.min(n, cap) });
  }
});

export function getTotals(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of stmtTotals.all() as { key: string; value: number }[]) out[r.key] = r.value;
  return out;
}
