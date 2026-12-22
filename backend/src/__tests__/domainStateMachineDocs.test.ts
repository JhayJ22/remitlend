/**
 * Guards `docs/domain-state-machines.md` against drift (#415).
 *
 * The canonical domain reference is only useful if it stays true. This test
 * re-derives the state sets from their real sources — the Soroban contract
 * enum, the database check constraints, and the modules that own each state —
 * and fails if the document and the code disagree, so a state can never be
 * renamed or removed without updating the reference (and vice versa).
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const read = (relativePath: string): string =>
  readFileSync(path.join(repoRoot, relativePath), 'utf8');

const DOMAIN_DOC_PATH = 'docs/domain-state-machines.md';

function getRustLoanEnumVariants(): string[] {
  const contractSource = read('contracts/loan_manager/src/lib.rs');
  const enumMatch = contractSource.match(/pub enum LoanStatus \{([\s\S]*?)\}/);

  expect(enumMatch).not.toBeNull();

  return ((enumMatch as RegExpMatchArray)[1] ?? '')
    .split('\n')
    .map((line) =>
      line
        .replace(/\/\/.*$/, '')
        .trim()
        .replace(/,$/, '')
        .trim(),
    )
    .filter((line) => /^[A-Z][A-Za-z]*$/.test(line));
}

describe('domain and state-machine reference', () => {
  const doc = read(DOMAIN_DOC_PATH);

  describe('loan states', () => {
    it('documents every variant of the on-chain LoanStatus enum', () => {
      const variants = getRustLoanEnumVariants();

      expect(variants.length).toBeGreaterThanOrEqual(7);

      for (const variant of variants) {
        expect(doc).toContain(`\`${variant}\``);
      }
    });

    it('documents the terminal-state classification for every loan state', () => {
      const terminalRows = doc
        .split('\n')
        .filter((line) => /^\| `[A-Z][A-Za-z]*` \| (yes|no) \|/.test(line));

      expect(terminalRows.length).toBeGreaterThanOrEqual(7);

      for (const row of terminalRows) {
        expect(row).toMatch(/\| (yes|no) \|/);
      }
    });

    it('keeps the mermaid lifecycle diagram aligned with the contract transitions', () => {
      const diagram = doc.match(/```mermaid([\s\S]*?)```/);
      expect(diagram).not.toBeNull();

      const body = (diagram as RegExpMatchArray)[1];
      expect(body).toContain('stateDiagram-v2');

      for (const transition of [
        'Pending --> Approved',
        'Pending --> Rejected',
        'Pending --> Cancelled',
        'Approved --> Approved',
        'Approved --> Repaid',
        'Approved --> Defaulted',
        'Approved --> Liquidated',
        'Repaid --> Repaid',
        'Defaulted --> Defaulted',
      ]) {
        expect(body).toContain(transition);
      }
    });

    it('cross-checks the markdown state table against the Rust enum and terminal classification', () => {
      const enumVariants = getRustLoanEnumVariants();
      const loanSectionStart = doc.indexOf('## Loan lifecycle');
      const transactionSectionStart = doc.indexOf('## Transaction submission');
      const loanSection = doc.slice(
        loanSectionStart,
        transactionSectionStart > loanSectionStart ? transactionSectionStart : undefined,
      );
      const stateRows = loanSection
        .split('\n')
        .map((line) => line.match(/^\| `([A-Z][A-Za-z]*)` \| (yes|no) \|/))
        .filter((match): match is RegExpMatchArray => match !== null)
        .map((match) => ({ state: match[1], terminal: match[2] === 'yes' }));

      // The markdown table must document exactly the Rust enum variants.
      expect(stateRows.map((row) => row.state).sort()).toEqual([...enumVariants].sort());

      // The terminal column must match TERMINAL_LOAN_STATES in the formal
      // verification table used by the contract tests.
      const verificationSource = read('contracts/loan_manager/src/formal_verification.rs');
      const terminalBlock = verificationSource.match(
        /pub const TERMINAL_LOAN_STATES: \[LoanStatus; \d+\] = \[([\s\S]*?)\];/,
      );
      expect(terminalBlock).not.toBeNull();
      const terminalBody = (terminalBlock as RegExpMatchArray)[1] ?? '';
      const rustTerminalStates = Array.from(
        terminalBody.matchAll(/LoanStatus::([A-Z][A-Za-z]*)/g),
      ).map((match) => match[1] ?? '');

      const markdownTerminalStates = stateRows
        .filter((row) => row.terminal)
        .map((row) => row.state)
        .sort();
      expect(rustTerminalStates.sort()).toEqual(markdownTerminalStates);
    });

    it('cross-checks the mermaid diagram against LOAN_TRANSITIONS in formal_verification.rs', () => {
      const diagram = doc.match(/```mermaid([\s\S]*?)```/);
      expect(diagram).not.toBeNull();
      const body = (diagram as RegExpMatchArray)[1] ?? '';

      const documentedTriples = body
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.includes('-->'))
        .map((line) => {
          const [left = '', right = ''] = line.split('-->');
          const from = left.trim();
          const [toPart = '', trigger] = right.split(':');
          const to = toPart.trim();
          if (from === '[*]' || to === '[*]' || !trigger) return null;
          const entry = (trigger.trim().split('(')[0] ?? '').trim();
          return `${from} ${entry} ${to}`;
        })
        .filter((triple): triple is string => triple !== null)
        .sort();

      const verificationSource = read('contracts/loan_manager/src/formal_verification.rs');
      const tableBlock = verificationSource.match(
        /loan_state_machine! \{([\s\S]*?)\n\}/,
      );
      expect(tableBlock).not.toBeNull();
      const tableBody = (tableBlock as RegExpMatchArray)[1] ?? '';
      const rustTriples = Array.from(
        tableBody.matchAll(
          /([A-Z][A-Za-z]*) -- "([a-z_]+)" --> ([A-Z][A-Za-z]*)/g,
        ),
      )
        .map((match) => `${match[1] ?? ''} ${match[2] ?? ''} ${match[3] ?? ''}`)
        .sort();

      expect(rustTriples).toEqual(documentedTriples);
    });
  });

  describe('database-backed state sets', () => {
    const checkConstraints: Array<{ migration: string; states: string[] }> = [
      {
        migration: 'backend/migrations/1779000000009_create-remittances-table.js',
        states: ['pending', 'processing', 'completed', 'failed'],
      },
      {
        migration: 'backend/migrations/1783000000013_notifications-add-status.js',
        states: ['unread', 'read', 'archived'],
      },
      {
        migration: 'backend/migrations/1802000000000_create-ledger-checkpoints.js',
        states: ['verified', 'suspect'],
      },
    ];

    it.each(checkConstraints)('$migration states are documented', ({ migration, states }) => {
      const source = read(migration);

      for (const state of states) {
        // The state must be enforced by the migration ...
        expect(source).toContain(state);
        // ... and described in the reference.
        expect(doc).toContain(`\`${state}\``);
      }
    });
  });

  describe('dispute states', () => {
    it('documents every dispute state and keeps it aligned with the state machine', () => {
      const source = read('backend/src/services/disputeStateMachine.ts');
      for (const state of ['open', 'under_review', 'resolved', 'dismissed']) {
        expect(source).toContain(`'${state}'`);
        expect(doc).toContain(`\`${state}\``);
      }
    });
  });

  describe('document hygiene', () => {
    it('references only files that exist in the repository', () => {
      const referenced =
        doc.match(/`(?:backend|frontend|contracts|docs|\.github)\/[^`\s]+`/g) ?? [];
      expect(referenced.length).toBeGreaterThan(5);

      const missing: string[] = [];
      for (const raw of referenced) {
        const candidate = raw.replace(/`/g, '').replace(/[.,)]$/, '');
        // Skip glob/pattern references (e.g. `backend/src/controllers/*`).
        if (candidate.includes('*')) continue;
        try {
          read(candidate);
        } catch {
          missing.push(candidate);
        }
      }

      expect(missing).toEqual([]);
    });

    it('documents the trace-context propagation points added in #414', () => {
      for (const required of [
        'frontend/src/app/lib/traceContext.ts',
        'backend/src/middleware/traceContext.ts',
        'chain_confirmation_total',
        'trace_context_requests_total{source="invalid"}',
      ]) {
        expect(doc).toContain(required);
      }
    });

    it('has no unresolved placeholders or TODO markers', () => {
      expect(doc).not.toMatch(/\bTODO\b|\bTBD\b|\bFIXME\b/);
    });
  });
});
