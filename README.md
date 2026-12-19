# RemitLend

[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](https://opensource.org/licenses/ISC)
[![Frontend: Next.js](https://img.shields.io/badge/Frontend-Next.js-black?logo=next.js)](https://nextjs.org/)
[![Backend: Express](https://img.shields.io/badge/Backend-Express.js-white?logo=express)](https://expressjs.com/)
[![Smart Contracts: Soroban](https://img.shields.io/badge/Smart_Contracts-Soroban-orange)](https://soroban.stellar.org/)
[![Stellar](https://img.shields.io/badge/Stellar-Soroban-purple)](https://stellar.org)

RemitLend treats remittance history as credit history. Migrant workers prove their financial reliability through monthly cross-border transfers, allowing them to receive fair loans without predatory fees. In return, lenders earn transparent yield powered by the Stellar network.

## ✨ Key Features

### For Borrowers
- **Credit Building**: Convert your existing remittance history into an actionable credit score.
- **Fair Rates**: Access loans with transparent, non-predatory interest rates.
- **Self-Custody**: Maintain full control of your assets using Stellar wallets.

### For Lenders
- **Transparent Yield**: Earn interest by providing liquidity to audited borrowing pools.
- **Risk Assessment**: Make informed decisions based on verifiable, on-chain remittance proofs (Remittance NFTs).

### Technical Highlights
- **NFT-Based Collateral**: Remittance NFTs serve as proof of reliability and loan collateral.
- **Decentralized Lending Pools**: Lenders provide liquidity and earn transparent yields.
- **Transparent & Auditable**: All transactions and loan terms recorded on-chain.

## 🏗 Project Structure

The repository is organized as a monorepo containing three core packages:

- **`backend/`**: Node.js/Express server providing API support, score generation, and metadata management.
- **`frontend/`**: Next.js web application providing the UI for both borrowers and lenders.
- **`contracts/`**: Soroban (Rust) smart contracts covering the lending pools, loan management, and NFT collateral logic.

*For a detailed look at how these components interact, see our [Architecture Diagram](ARCHITECTURE.md).*
*New contributor? Start with the in-repo wiki: [docs/wiki/README.md](docs/wiki/README.md).*
*Looking for deployed contract IDs? See [docs/deployed-contracts.md](docs/deployed-contracts.md).*
*Need the canonical state machine for loans, transactions, remittances, and
webhooks? See [docs/domain-state-machines.md](docs/domain-state-machines.md).*
*Reviewing a security-sensitive change? Start from
[docs/SECURITY-ASSUMPTIONS.md](docs/SECURITY-ASSUMPTIONS.md) (assumptions,
limitations, and compensating controls).*

### Soroban Transaction-Building SDK

The platform ships a typed Soroban transaction-building SDK (`frontend/src/lib/sorobanSdk.ts`)
that centralizes how clients construct, preview, and submit contract invocations.

- **Typed intents**: `TransactionIntent` enumerates the supported operations
  (`deposit`, `withdraw`, `borrow`, `repay`, `claimYield`, `mintRemittanceNft`).
  Each intent maps to a typed argument shape; unsupported intents are rejected
  before any transaction is built.
- **Network selection**: `selectNetwork(network)` resolves the RPC URL and
  network passphrase for `testnet`, `futurenet`, and `mainnet`. Unknown networks
  throw instead of silently defaulting.
- **Exact integer amounts**: all financial amounts are `bigint` in the asset's
  smallest unit (stroops for XLM). Floating-point amounts are rejected so no
  rounding or precision loss can occur.
- **Simulation guards**: every built transaction is simulated via
  `simulateTransaction` before signing. The SDK decodes the simulation result
  into a typed `TransactionPreview` (fee, resource footprint, and the decoded
  list of operations) and refuses to proceed if simulation fails or the
  footprint is missing.
- **Expiry checks**: previews carry the simulation's `maxTime`/ledger bounds;
  `assertPreviewFresh(preview)` rejects stale previews so a caller cannot sign
  a transaction whose preconditions have drifted.
- **Explicit consent before signing**: `signWithConsent(preview, signer)` requires
  the caller to pass an inspected `TransactionPreview`. The SDK exposes the
  decoded operations and requires an explicit `acknowledgeOperations` callback
  that returns `true` only after the caller has reviewed them; otherwise signing
  is aborted with no partial side effects.

Failure behavior: invalid intents, unknown networks, non-integer amounts,
failed simulations, and stale previews all throw typed errors before any
signature is requested, so no partial financial side effects can occur.

Compatibility: the SDK is additive and does not change existing contract
entry points or stored schemas. Callers migrating from ad-hoc
`SorobanRpc`/`TransactionBuilder` usage should route through the SDK helpers to
gain the simulation and consent guards.

### API Reference

The backend exposes an interactive Swagger UI for exploring and testing API endpoints. Start the backend server (see [Quick Start](#quick-start-with-docker-recommended) or [Manual Setup](#manual-setup)), then open:

- **Swagger UI**: [http://localhost:3001/docs](http://localhost:3001/docs)
- **OpenAPI JSON**: [http://localhost:3001/docs.json](http://localhost:3001/docs.json)

Both endpoints are gated to non-production environments (`NODE_ENV !== "production"`).

### Webhooks

RemitLend supports real-time event notifications via webhooks. See the
[Webhook Integration Guide](docs/webhooks.md) for details on subscribing,
event payloads, retry semantics, circuit-breaker behavior, and HMAC signature
verification.

- **Swagger UI**: [http://localhost:3001/docs](http://localhost:3001/docs)
- **OpenAPI JSON**: [http://localhost:3001/docs.json](http://localhost:3001/docs.json)

Both endpoints are gated to non-production environments (`NODE_ENV !== "production"`).

## 🛠 Tech Stack

- **Blockchain**: [Stellar](https://stellar.org) (Soroban Smart Contracts)
- **Frontend**: Next.js 16, React 19, TypeScript, Tailwind CSS
- **Backend**: Node.js, Express, TypeScript, Jest
- **Wallet Integration**: [Stellar Wallet Kit](https://github.com/stellar/stellar-wallet-kit) (Freighter)

## 🏁 Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) (v18 or higher)
- [npm](https://www.npmjs.com/) or [yarn](https://yarnpkg.com/)
- [Docker & Docker Compose](https://www.docker.com/) (Recommended for easy setup)
- [Rust & Cargo](https://rustup.rs/) (Required for contract development)
- [Soroban CLI](https://soroban.stellar.org/docs/getting-started/setup) (Required for contract deployment)
- [Stellar Wallet](https://www.stellar.org/ecosystem/wallets) (Freighter recommended for testing)

### Quick Start with Docker (Recommended)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/LabsCrypt/remitlend.git
   cd remitlend
   ```

2. **Configure environment:**
   ```bash
   cp backend/.env.example backend/.env
   ```
   Edit `backend/.env` if needed (defaults work for local development).

3. **Start all services:**
   ```bash
   docker compose up --build
   ```
   Docker Compose uses healthchecks so services start cleanly:
   - PostgreSQL (`db`) is marked healthy via `pg_isready`
   - The backend waits for healthy Postgres before starting, runs `npm run migrate:up`, then starts the API
   - The backend container is marked healthy by polling `GET /health` every 10 seconds (3 retries)

4. **Access the application:**
   - Frontend: [http://localhost:3000](http://localhost:3000)
   - Backend API: [http://localhost:3001](http://localhost:3001)
   - API Documentation: [http://localhost:3001/docs](http://localhost:3001/docs)

### Manual Setup

#### Backend Setup

1. **Navigate to backend directory:**
   ```bash
   cd backend
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Configure environment:**
   ```bash
   cp .env.example .env
   ```
   Update `.env` with your configuration (at minimum `DATABASE_URL` for PostgreSQL):
   ```env
   CORS_ALLOWED_ORIGINS=http://localhost:3000
   PORT=3001
   NODE_ENV=development
   DATABASE_URL=postgres://postgres:postgres@localhost:5432/remitlend
   ```

4. **Apply database migrations** (creates `scores`, `loan_events`, `indexer_state`, and other tables):
   ```bash
   npm run migrate:up
   ```
   Migration scripts use the colon form (`migrate:up` / `migrate:down`), which is the standard npm convention.

5. **Run development server:**
   ```bash
   npm run dev
   ```

6. **Available scripts:**
   - `npm run dev` - Start development server with hot reload
   - `npm run build` - Build for production
   - `npm start` - Run production build
   - `npm test` - Run test suite
   - `npm run lint` - Check code quality
   - `npm run format` - Format code with Prettier

#### Frontend Setup

1. **Navigate to frontend directory:**
   ```bash
   cd frontend
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Run development server:**
   ```bash
   npm run dev
   ```

4. **Access the application:**
   Open [http://localhost:3000](http://localhost:3000) in your browser

5. **Available scripts:**
   - `npm run dev` - Start development server
   - `npm run build` - Build for production
   - `npm start` - Run production build
   - `npm run lint` - Check code quality

#### Smart Contracts Setup

1. **Install Rust and wasm32 target:**
   ```bash
   rustup target add wasm32-unknown-unknown
   ```

2. **Install Soroban CLI:**
   ```bash
   cargo install --locked soroban-cli
   ```

3. **Navigate to contracts directory:**
   ```bash
   cd contracts
   ```

4. **Build all contracts:**
   ```bash
   cargo build --target wasm32-unknown-unknown --release
   ```

5. **Run tests:**
   ```bash
   cargo test
   ```

6. **Deploy to testnet (example):**
   ```bash
   soroban contract deploy \
     --wasm target/wasm32-unknown-unknown/release/remittance_nft.wasm \
     --source <YOUR_SECRET_KEY> \
     --rpc-url https://soroban-testnet.stellar.org \
     --network-passphrase "Test SDF Network ; September 2015"
   ```

## 🔒 Security

For details on how to report a security vulnerability, please see our [Security Policy](SECURITY.md).

## 🤝 Contributing

We w

/* … truncated 1600 chars — edit only what you need near the top … */
<!-- handsoff-issue-834 -->
- #834: frontend: implement locale-aware date, calendar, and timezone preferences
<!-- handsoff-issue-833 -->
- #833: frontend: add assisted application mode with save-and-resume checkpoints

<!-- handsoff-issue-717 -->
- #717: contracts: constrain configurable schedules and vector cardinality at writes

## Handsoff notes

<!-- handsoff-issue-676 -->
- #676: borrowers: expose a payoff quote with a ledger-time validity window
