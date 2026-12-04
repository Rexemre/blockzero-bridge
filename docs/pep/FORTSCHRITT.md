# wPEP-Brücke: Fortschritt und Fahrplan

Regel: kein Mainnet-Deploy, keine echte PEP-Verwahrung und kein Liquiditätspool ohne Marlons ausdrückliches Ja
unmittelbar vor dem scharfen Schritt. Arena-Upgrade und USDT (Plappy/Block Runner) nicht anfassen; alles hier im
Zweig `feature/wpep` von `Rexemre/blockzero-bridge`.

## Stufe 1: Knoten + Grundbau (04.12.2026, Task 20261204-134241-dbcd) — erledigt
- Pepecoin Core v1.1.0 auf dem mailcow-VPS (systemd `pepecoind`, SHA-256 geprüft, `deploy/pep/`), synchronisiert;
  Messung 04.12. ~13:15: Kopfzeilen 1 320 567, Blöcke 154 079, ~100 000 Blöcke/min bei frühen (leeren) Blöcken.
- Verträge `contracts/pep/` + Tests `test/pep/` (`npx hardhat --config hardhat.pep.config.ts test`: 11 grün, inkl. Gebühr 0,8 %).
- Relayer-Kern `pep-relayer/` (`npm test`: 9 grün), `scripts/node-check.ts` gegen den echten Knoten: Adressregeln
  stimmen mit `validateaddress` überein, `listsinceblock` läuft.
- Architektur: `docs/pep/ARCHITEKTUR.md`.

## Stufe 2: Testnetz-Durchstich (geschätzt 3-4 Arbeitstage)
1. Knoten fertig synchronisiert prüfen (`pepecoin-cli getblockchaininfo`, blocks = headers).
2. Zweiter Knoten im Pepecoin-Testnetz (`-testnet`, eigener Datadir/Port 44873) oder regtest für Ende-zu-Ende-Tests.
3. Deploy-Skript `scripts/pep/deploy.ts`: WPEP, PepWrapClaim, PepBridge, TimelockController; auf BSC-Testnet 97
   (Testnet-BNB aus Faucet, kein echtes Geld).
4. Relayer-Dienst verdrahten: API (`POST /api/pep/deposit-address`, `GET /api/pep/vouchers/:evm`, `/api/pep/status`),
   Poll-Schleife, BSC-Scan für `WrapClaimed` (→ `claimed`) und `UnwrapRequested` (Blockscan-Muster wie BLOZ, kein
   `eth_getLogs`).
5. Auszahlung (Unwrap) aus der Hot-Wallet mit Idempotenz-Sperre (Status `paying` vor `sendtoaddress`, txid speichern).
6. Ende-zu-Ende: Testnet-PEP einzahlen → Gutschein → claim → unwrap → PEP zurück.

## Stufe 3: Sicherheit + Betrieb (geschätzt 4-5 Arbeitstage)
1. Kaltreserve 2-von-3 (Schlüsselorte siehe Architektur), watch-only im Knoten, Sweep hot→kalt, Nachfüll-Ablauf mit
   zwei Unterschriften als Skript + Probe im Testnetz.
2. Safe 2-von-3 auf BSC + Timelock 48 h, Rollenübergabe testen (Testnet).
3. `pep-health` (Timer 5 min, analog `bridge-health`): Knoten, Peers, Cursor, offene Gutscheine, Reserve (hot+kalt) vs.
   `totalSupply`, `reorg_after_voucher`, orphan/over_cap.
4. Wallet-Verschlüsselung, Backups (`wallet.dat` + DB) verschlüsselt in den Tresor.
5. Unabhängiger Prüf-Agent (Verträge + Relayer), Funde beheben.

## Stufe 4: Web + Text (geschätzt 2-3 Arbeitstage)
- Seite bridge.bloz.org/pep: Einzahladresse, Gutschein einlösen, Unwrap mit Adressprüfung, öffentlicher
  Reserve-Nachweis, klare Verwahrungs-Erklärung (G10).

## Stufe 5: Mainnet (nur mit Marlons Ja, je Schritt)
1. Mainnet-Deploy der Verträge (Gas, Ja nötig).
2. Freigabe echter Einzahlungen mit niedrigen Grenzen (z.B. 10 000 PEP je Gutschein, 50 000 PEP/Tag).
3. Optional Liquiditätspool (Geld, eigenes Ja).
4. Danach Gamehub-Anbindung (Plappy/Block Runner/Arena, eigene Aufträge; erst nach Arena/USDT).

## Restzeit
Stufen 2-4 zusammen etwa 9-12 Arbeitstage, also 2-3 Wochen Kalenderzeit mit Prüfschleifen; Stufe 5 hängt an Marlons
Freigaben. Gamehub-Anbindung zusätzlich 3-5 Tage.

## Nachträge
- 04.12.2026 13:56 Marlon: Gebühr 0,8 % auf Wrap und Unwrap zusätzlich zu den Netzkosten → in `BridgeFee.sol`
  eingebaut (siehe Architektur, Abschnitt Gebühr), Tests decken Brutto/Netto/Treasury und die 3-%-Obergrenze ab.
- Unabhängiger Prüf-Agent 04.12.: führende «1» wurde als Adresse akzeptiert (behoben, on-chain und Relayer),
  Reorg zurück in den Mempool (behoben), Gutschein-Gültigkeit 30 Tage → 72 h, Fensterzähler ehrlich dokumentiert,
  Float-Grenze bei Beträgen über 90 Mio. PEP (wirft jetzt). Offen für Stufe 3: `reorg_after_voucher` pausiert
  PepWrapClaim automatisch; «seen»-Einzahlungen, die aus dem Mempool fallen, per `gettransaction` nachprüfen.
