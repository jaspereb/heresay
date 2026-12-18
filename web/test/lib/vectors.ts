// Types and loaders for protocol/vectors/*.json, shared by every TypeScript test that runs them.
import type { AgentFile, DiffHunk, NoteStatus, QuoteResult, SendInfo, Decision } from '../../src/protocol/types.ts';
import { readJson } from './repo.ts';

export interface VectorFile<C> { about: string; fields: Record<string, string>; cases: C[] }

export interface NormalizeCase {
  id: string; name: string; input: string; tier1: string; tier2: string;
  spans?: { tier: 1 | 2; out: [number, number]; raw: [number, number] }[];
}
export interface AnchorCase {
  id: string; name: string; pages: string[]; page: number; quote: string; hint: [number, number] | null;
  expect: QuoteResult;
}
export interface StatusCase {
  id: string; name: string;
  input: {
    round: number;
    note: { id: string; number: number; rev: number; sentRev: number; deleted: boolean };
    send: SendInfo | null;
    decisions: Record<string, Decision>;
    agent: AgentFile | null;
  };
  expect: NoteStatus;
}
export interface DiffCase { id: string; name: string; old: string; new: string; hunks: DiffHunk[] }

export const normalizeVectors = () => readJson<VectorFile<NormalizeCase>>('protocol/vectors/normalize.json');
export const anchorVectors = () => readJson<VectorFile<AnchorCase>>('protocol/vectors/anchor.json');
export const statusVectors = () => readJson<VectorFile<StatusCase>>('protocol/vectors/status.json');
export const diffVectors = () => readJson<VectorFile<DiffCase>>('protocol/vectors/diff.json');
