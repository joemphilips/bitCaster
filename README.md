<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/mark-on-dark.svg">
  <img src="brand/mark-on-light.svg" alt="bitCaster logo" width="96">
</picture>

# bitCaster

**Free, privacy-focused, Bitcoin-native prediction markets powered by Cashu ecash**

bitCaster is a decentralised prediction market platform where:

- Market positions are represented as **Cashu conditional tokens** (CTF) — ecash that only becomes spendable when a specific outcome is attested by a DLC oracle
- **No accounts, no KYC, no custodians** — settlement is enforced cryptographically by the mint
- **Nostr** provides identity (optional), oracle announcements, and Nostr Wallet Connect (NWC)
- The Cashu mint runs **CDK** (the Cashu Development Kit in Rust) with the NUT-CTF extension

The relevant NUT specifications are in the `nuts/` submodule (branch `nuts_for_prediction_markets`):

| Spec | Description |
|------|-------------|
| `NUT-CTF.md` | Core conditional token mint/settle flow |
| `NUT-CTF-split-merge.md` | Split one outcome token into multiple sub-outcomes |
| `NUT-CTF-numeric.md` | Numeric range outcome tokens |

Or checkout this [PR](https://github.com/cashubtc/nuts/pull/337)

---

## Monorepo Structure

```
bitCaster/
├── nuts/               submodule — NUT specs (joemphilips/nuts @ nuts_for_prediction_markets)
├── cdk/                submodule — Cashu Development Kit (joemphilips/cdk @ bitCaster)
├── bitCaster-design/   React design tool with product specs and UI mockups
├── bitCaster-app/      PWA frontend (React 19 + Vite + cashu-ts + NDK)
└── BitCaster.Server/   Matching engine + real-time price feed (ASP.NET minimal API + SignalR)
```

---

## Prerequisites

| Tool | Version |
|------|---------|
| git | ≥ 2.28 |
| Node.js | ≥ 22 (LTS) |
| pnpm / npm | ≥ 9 |
| Rust + cargo | latest stable (to build CDK locally) |
| .NET SDK | ≥ 11.0 (for the public contracts) |
| Docker | latest (for mintd via docker-compose) |

---

## Quick Start

### 1. Clone with submodules

```bash
git clone --recurse-submodules git@github.com:joemphilips/bitCaster.git
cd bitCaster
```

> **Note on the `cdk` submodule:** The `bitCaster` branch must be pushed to
> `git@github.com:joemphilips/cdk.git` before `git submodule update --init cdk`
> will succeed for other contributors.  The branch has now been pushed.

If you cloned without `--recurse-submodules`:

```bash
git submodule update --init --recursive
```

### 2. Frontend (PWA)

```bash
npm install                   # run from the public repository root
cd bitCaster-app
cp .env.example .env          # set VITE_MINT_URL to your mint
npm run dev                   # -> http://localhost:5273
```

Build for production:

```bash
npm run build                 # output in dist/
```

For an environment switch in the user menu, set these values before the build:

- `VITE_BITCASTER_ENVIRONMENT`: `mainnet` or `testnet` for this deployment.
- `VITE_ALTERNATE_ORIGIN`: the approved HTTPS origin of the other deployment.

Use only an origin, with no credentials, path, query, or fragment. The target
must differ from the current origin. Missing or invalid settings hide the link.
Keep both values empty for local development. The frontend server does not
inject these settings at runtime. Rebuild after changing them.
The link opens the other deployment without transferring wallet or login state.

### 3. Matching Engine Server

```bash
cd BitCaster.Server
dotnet run                    # → http://localhost:5000
```

The server provides:
- **CLOB matching engine** — `POST /api/v1/orders`, `DELETE /api/v1/orders/{id}`
- **Orderbook snapshots** — `GET /api/v1/markets/{marketId}/orderbook`
- **Real-time price feed** — SignalR hub at `/hubs/market` (broadcasts `OrderBookUpdated` and `TradeExecuted`)

Order books are in-memory and ephemeral — if the server restarts, users resubmit orders. The mint remains the source of truth for token state.

### 4. Local Dev (all services)

Run all three services in separate terminals:

```bash
# Terminal 1: Start mint
docker compose --profile setup run --rm --build mintd-setup
docker compose up mintd

# Terminal 2: Start server
cd BitCaster.Server && dotnet run

# Terminal 3: Start frontend
npm install                   # run from the public repository root
cd bitCaster-app && npm run dev
```

Run `mintd-setup` only for a new, owned local mint store. It refuses an
initialized store. The named `mint-work` volume retains the mint state.
Ordinary `up` and `restart` read the stored configuration without importing it.
Do not delete a volume or retry with a different signer to fix a startup error.
The example uses a public test mnemonic and fakewallet. Never use real funds.
For an old store, stop its writer and review an explicit `config init
--existing-mint` import with the same signer and a complete configuration.
Do not import old container-local SQLite files automatically.

For CI, use both Compose files, set `MINT_IMAGE` to a reviewed immutable image,
and use one unique project name for setup, startup, and cleanup. The CI override
removes the local mint build. Obtain the reviewed image before running setup.
Remove only that project's owned volume
after the check. Do not run `down --volumes` against a developer's project.

### 5. CDK mint (standalone)

```bash
cd cdk
cargo run --bin cdk-mintd -- --help
```

Refer to `cdk/README.md` for full configuration options.

## Design System

UI mockups and product specifications live in `bitCaster-design/` (branch `bitCaster`).
The frontend in `bitCaster-app/` consumes the same design tokens (Tailwind palette, typography).

---

## NUT-CTF Protocol Summary

1. **Oracle announces** an event outcome as a Nostr event (kind 88)
2. **Mint registers** the announcement and derives a `condition_id`
3. **Users mint CTF tokens** locked to a `condition_id` (stake on an outcome)
4. **Oracle attests** — publishes the result as a Nostr event
5. **Mint settles** — winners swap their CTF tokens for regular sats; losing tokens become unspendable

See `nuts/NUT-CTF.md` for the complete specification.

---

## Architecture

```
User Browser (PWA)
  │  cashu-ts   ←→  CDK mintd (Azure Container Apps)
  │  NDK        ←→  Nostr relays (oracle announcements)
  │  NWC        ←→  Lightning wallet (top-up)
  │  SignalR    ←→  BitCaster.Server (matching engine + price feed)
  │  REST       ←→  BitCaster.Server (order submission)
  │
  └─ Azure Static Web Apps (CDN)

BitCaster.Server
  └─ In-memory order books (ConcurrentDictionary per market)

CDK mintd
  ├─ PostgreSQL Flexible Server (state)
  └─ Key Vault (mint keys)
```

---

## Documentation

Full documentation is available at **https://bitcasterdoc.com/**

---

## Contributing

1. Fork the repo and create a feature branch
2. Run `npm run typecheck` in `bitCaster-app/` before opening a PR
3. For mint changes, run the CDK test suite: `cargo test -p cdk`
4. For CDK changes, run `cargo test -p cdk`

---

## License

This repository uses the [Apache License 2.0](LICENSE).
[NOTICE](NOTICE) gives the copyright notice and lists the third-party material in this repository.
Third-party components keep their own licenses.

For the logo files, see [`brand/README.md`](brand/README.md).
